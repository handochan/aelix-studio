import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import yaml from 'js-yaml';

const projectRoot = resolve(__dirname, '../../..');
const checker = join(projectRoot, 'packages/shared-scripts/src/native-dependencies.js');
const { nativeDependencyProblems } = require(checker) as {
  nativeDependencyProblems: (app: string, target: string, declared?: string) => { checked: number; problems: string[] };
};
const { oldestSystems } = JSON.parse(
  readFileSync(join(projectRoot, 'scripts/studio-preview/baseline.json'), 'utf8')
) as { oldestSystems: Record<string, string> };

const uint32 = (...values: number[]): Buffer => {
  const data = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => data.writeUInt32LE(value, index * 4));
  return data;
};
const padded = (data: Buffer, size: number): Buffer => Buffer.concat([data], Math.ceil(data.length / size) * size);

type MachO = {
  arch?: 'x64' | 'arm64';
  program?: boolean;
  needs?: string[];
  weak?: string[];
  others?: Array<[number, string]>;
  searchPaths?: string[];
  macos?: [number, number];
  versionCommand?: 0x24 | 0x32;
};

function machO({
  arch = 'x64',
  program = false,
  needs = [],
  weak = [],
  searchPaths = [],
  others = [],
  macos = [13, 5],
  versionCommand = 0x32,
}: MachO): Buffer {
  const command = (kind: number, ...parts: Buffer[]): Buffer => {
    const body = padded(Buffer.concat(parts), 8);
    return Buffer.concat([uint32(kind, body.length + 8), body]);
  };
  const library = (kind: number, name: string): Buffer => command(kind, uint32(24, 0, 0, 0), Buffer.from(`${name}\0`));
  const commands = [
    ...needs.map((name) => library(0xc, name)),
    ...weak.map((name) => library(0x80000018, name)),
    ...others.map(([kind, name]) => library(kind, name)),
    ...searchPaths.map((name) => command(0x8000001c, uint32(12), Buffer.from(`${name}\0`))),
    // The newer of the two commands names the system before its version.
    command(versionCommand, uint32(...(versionCommand === 0x32 ? [1] : []), macos[0] * 65536 + macos[1] * 256, 0, 0)),
  ];
  const cpu = arch === 'x64' ? 0x1000007 : 0x100000c;
  return Buffer.concat([uint32(0xfeedfacf, cpu, 0, program ? 2 : 6, commands.length, 0, 0, 0), ...commands]);
}

function universal(...files: Buffer[]): Buffer {
  const list = Buffer.alloc(8 + files.length * 20);
  list.writeUInt32BE(0xcafebabe, 0);
  list.writeUInt32BE(files.length, 4);
  let start = list.length;
  files.forEach((file, index) => {
    list.writeUInt32BE(start, 16 + index * 20);
    start += file.length;
  });
  return Buffer.concat([list, ...files]);
}

type Elf = {
  machine?: number;
  needs?: string[];
  rpath?: string;
  runpath?: string;
  versions?: string[];
  weak?: string[];
  loader?: string;
};

function elf({ machine = 62, needs = [], rpath, runpath, versions = [], weak = [], loader = '' }: Elf): Buffer {
  const base = 0x400000;
  let strings = '\0';
  const add = (value: string): number => {
    strings += `${value}\0`;
    return strings.length - value.length - 1;
  };
  const loaderAt = add(loader);
  const entries = needs.map((name) => [1, add(name)]);
  if (rpath !== undefined) entries.push([15, add(rpath)]);
  if (runpath !== undefined) entries.push([29, add(runpath)]);
  const used = [...versions.map((name) => [add(name), 0]), ...weak.map((name) => [add(name), 2])];
  const libraryName = add('libc.so.6');

  const stringsAt = 64 + 3 * 56;
  const text = padded(Buffer.from(strings), 8);
  const versionsAt = stringsAt + text.length;
  const library = Buffer.alloc(16);
  library.writeUInt16LE(1, 0);
  library.writeUInt16LE(used.length, 2);
  library.writeUInt32LE(libraryName, 4);
  library.writeUInt32LE(16, 8);
  const records = used.map(([name, flags]) => {
    const record = Buffer.alloc(16);
    record.writeUInt16LE(flags, 4);
    record.writeUInt32LE(name, 8);
    record.writeUInt32LE(16, 12);
    return record;
  });
  const dynamicAt = versionsAt + 16 + records.length * 16;
  entries.push([5, base + stringsAt]);
  if (used.length) entries.push([0x6ffffffe, base + versionsAt], [0x6fffffff, 1]);
  const dynamic = Buffer.concat([...entries, [0, 0]].map(([tag, value]) => uint32(tag, 0, value, 0)));
  const size = dynamicAt + dynamic.length;

  const header = Buffer.alloc(64);
  header.write('\x7fELF\x02\x01', 'latin1');
  header.writeUInt16LE(machine, 18);
  header.writeUInt32LE(64, 32);
  header.writeUInt16LE(56, 54);
  header.writeUInt16LE(3, 56);
  const segment = (kind: number, at: number, length: number): Buffer =>
    uint32(kind, 0, at, 0, base + at, 0, base + at, 0, length, 0, length, 0, 8, 0);
  return Buffer.concat([
    header,
    segment(1, 0, size),
    segment(2, dynamicAt, dynamic.length),
    segment(loader ? 3 : 0, stringsAt + loaderAt, loader.length + 1),
    text,
    library,
    ...records,
    dynamic,
  ]);
}

type Pe = { machine?: number; needs?: string[]; delayed?: string[] };

function pe({ machine = 0x8664, needs = [], delayed = [] }: Pe): Buffer {
  const [address, raw] = [0x1000, 0x200];
  const tables = (needs.length + 1) * 20 + (delayed.length + 1) * 32;
  let names = '';
  const add = (name: string): number => {
    names += `${name}\0`;
    return address + tables + names.length - name.length - 1;
  };
  const section = Buffer.concat([
    ...needs.map((name) => uint32(0, 0, 0, add(name), 1)),
    Buffer.alloc(20),
    ...delayed.map((name) => uint32(1, add(name), 0, 0, 0, 0, 0, 0)),
    Buffer.alloc(32),
    Buffer.from(names),
  ]);
  const start = Buffer.alloc(raw);
  start.write('MZ', 0);
  start.writeUInt32LE(64, 60);
  start.write('PE', 64);
  start.writeUInt16LE(machine, 68);
  start.writeUInt16LE(1, 70);
  start.writeUInt16LE(240, 84);
  start.writeUInt16LE(0x20b, 88);
  start.writeUInt32LE(16, 88 + 108);
  start.writeUInt32LE(address, 200 + 8);
  start.writeUInt32LE(address + (needs.length + 1) * 20, 200 + 13 * 8);
  uint32(section.length, address, section.length, raw).copy(start, 88 + 240 + 8);
  return Buffer.concat([start, section]);
}

describe('native dependencies of an installed app', () => {
  let temporary: string;
  let app: string;

  beforeEach(() => {
    temporary = mkdtempSync(join(tmpdir(), 'native dependencies 한글 '));
    app = join(temporary, 'app');
    mkdirSync(app);
  });

  afterEach(() => rmSync(temporary, { recursive: true, force: true }));

  function write(name: string, content: Buffer | string): void {
    mkdirSync(dirname(join(app, name)), { recursive: true });
    writeFileSync(join(app, name), content);
  }

  describe('on macOS', () => {
    const homebrew = '/usr/local/opt/libgit2/lib/libgit2.1.9.dylib';
    const newFramework = '/System/Library/Frameworks/FoundationModels.framework/Versions/A/FoundationModels';
    const problems = (): string[] => nativeDependencyProblems(app, 'darwin-x64').problems;
    const info = (entry: string): void => write('Contents/Info.plist', `<plist><dict>\n${entry}\n</dict></plist>\n`);

    beforeEach(() => info(`<key>LSMinimumSystemVersion</key>\n<string>${oldestSystems.macos}</string>`));

    it('accepts what macOS and the app itself provide', () => {
      const system = ['/usr/lib/libSystem.B.dylib', '/System/Library/Frameworks/AppKit.framework/Versions/C/AppKit'];
      write(
        'Contents/MacOS/Studio',
        machO({
          program: true,
          needs: [...system, '@rpath/Kit.framework/Versions/Current/Kit'],
          searchPaths: ['@executable_path/../Frameworks'],
        })
      );
      // A file also starts on an older macOS without a framework that is optional for it.
      const kit = { needs: ['@loader_path/Libraries/libgl.dylib'], weak: ['@rpath/Other.dylib', newFramework] };
      write(
        'Contents/Frameworks/Kit.framework/Versions/A/Kit',
        universal(machO({ ...kit, arch: 'arm64', macos: [14, 0] }), machO(kit))
      );
      symlinkSync('A', join(app, 'Contents/Frameworks/Kit.framework/Versions/Current'), 'junction');
      write('Contents/Frameworks/Kit.framework/Versions/A/Libraries/libgl.dylib', machO({ macos: [10, 9] }));
      write('Contents/Frameworks/Other.dylib', machO({}));
      expect(nativeDependencyProblems(app, 'darwin-x64')).toEqual({ checked: 4, problems: [] });
    });

    it.each<[string, MachO, string]>([
      ['a library of the build machine', { needs: [homebrew] }, `needs ${homebrew}, which neither the`],
      ['the same library as an optional one', { weak: [homebrew] }, `needs ${homebrew}, which neither the`],
      [
        'a missing library of the app',
        { needs: ['@rpath/libgone.dylib'] },
        'needs @rpath/libgone.dylib, which neither',
      ],
      [
        'a file outside the app',
        { needs: ['@loader_path/../beside.dylib'] },
        'needs @loader_path/../beside.dylib, which',
      ],
      ['a newer macOS', { macos: [13, 6] }, 'needs macos 13.6, but the oldest promised system has 13.5'],
      ['another processor', { arch: 'arm64' }, 'is made for another processor'],
      [
        'a folder of the build machine',
        { searchPaths: ['/opt/build/lib'] },
        'searches the folder "/opt/build/lib" outside the app',
      ],
      [
        'a framework that only a newer macOS has',
        { needs: [newFramework] },
        `needs ${newFramework}, which neither the`,
      ],
      [
        'a library that macOS does not have',
        { needs: ['/usr/lib/libnew.dylib'] },
        'needs /usr/lib/libnew.dylib, which',
      ],
      ['a newer macOS in the older form', { macos: [14, 0], versionCommand: 0x24 }, 'needs macos 14.0, but the oldest'],
      ['a library that is loaded late', { others: [[0x20, homebrew]] }, `needs ${homebrew}, which neither the`],
      ['a library that is passed on', { others: [[0x8000001f, homebrew]] }, `needs ${homebrew}, which neither the`],
      ['a library that needs this one', { others: [[0x80000023, homebrew]] }, `needs ${homebrew}, which neither the`],
    ])('reports %s', (_, file, problem) => {
      writeFileSync(join(temporary, 'beside.dylib'), machO({}));
      write('good', machO({}));
      write('host', machO({ program: true, searchPaths: ['@executable_path'], ...file }));
      expect(problems()).toEqual([expect.stringContaining(`host ${problem}`)]);
    });

    it('reports an app that names another oldest macOS or none', () => {
      write('host', machO({}));
      info('<key>LSMinimumSystemVersion</key>\n<string>11.0</string>');
      expect(problems()).toEqual(['Info.plist names macos 11.0 as the oldest system instead of 13.5']);
      info('<key>CFBundleName</key>\n<string>13.5</string>');
      expect(problems()).toEqual(['Info.plist names macos undefined as the oldest system instead of 13.5']);
    });

    it('does not expect the bundled Python and the Host to search where only the app does', () => {
      const host = 'Contents/Resources/bundled-aioncore/darwin-x64/aelix-studio-host';
      const resources = 'Contents/Resources/studio-preview';
      write('Contents/MacOS/Studio', machO({ program: true, searchPaths: ['@executable_path/../Frameworks'] }));
      write('Contents/Frameworks/libffmpeg.dylib', machO({}));
      write(`${resources}/python/bin/python3.12`, machO({ program: true, searchPaths: ['@executable_path/../lib'] }));
      write(`${resources}/python/lib/libssl.dylib`, machO({}));
      write(host, machO({ program: true, needs: ['@rpath/libffmpeg.dylib'] }));
      write(`${resources}/native-site/module.so`, machO({ needs: ['@rpath/libssl.dylib', '@rpath/libffmpeg.dylib'] }));
      expect(problems()).toEqual(
        [host, `${resources}/native-site/module.so`].map(
          (name) => `${name} needs @rpath/libffmpeg.dylib, which neither the package nor the system provides`
        )
      );
    });
  });

  describe('on Linux', () => {
    const { deb } = yaml.load(readFileSync(join(projectRoot, 'packages/desktop/electron-builder.yml'), 'utf8')) as {
      deb: { depends: string[] };
    };
    const problems = (target = 'linux-x64', declared = deb.depends.join(', ')): string[] =>
      nativeDependencyProblems(app, target, declared).problems;

    it.each([
      ['linux-x64', 62, '/lib64/ld-linux-x86-64.so.2'],
      ['linux-arm64', 183, '/lib/ld-linux-aarch64.so.1'],
    ])('accepts what the package and its declared dependencies provide on %s', (target, machine, loader) => {
      const needs = ['libc.so.6', 'libgtk-3.so.0', 'libnss3.so', 'libatspi.so.0', 'libgbm.so.1', 'libasound.so.2'];
      const versions = ['GLIBC_2.4', 'GLIBC_2.31', 'GLIBCXX_3.4.28', 'CXXABI_1.3.12', 'NSS_9.9'];
      write('studio', elf({ machine, loader, needs: [...needs, 'libffmpeg.so'], runpath: '$ORIGIN', versions }));
      write('libffmpeg.so', elf({ machine, runpath: '' }));
      write('viewer', elf({ machine, needs: ['libffmpeg.so'], rpath: '$ORIGIN' }));
      write('python/lib/libpython3.so', elf({ machine, needs: ['$ORIGIN/../lib/libpython3.12.so.1.0'] }));
      write('python/lib/libpython3.12.so.1.0', elf({ machine, runpath: '$ORIGIN/../lib:/tools/deps/lib' }));
      write('optional.so', elf({ machine, needs: ['libc.so.6'], weak: ['GLIBC_2.39'] }));
      expect(problems(target)).toEqual([]);
    });

    it.each<[string, Elf, string]>([
      [
        'a newer glibc',
        { versions: ['GLIBC_2.31', 'GLIBC_2.34', 'GLIBC_2.4'] },
        'needs glibc 2.34, but the oldest promised',
      ],
      [
        'a newer C++ library',
        { versions: ['GLIBCXX_3.4.29'] },
        'needs glibcxx 3.4.29, but the oldest promised system has',
      ],
      ['an unknown library', { needs: ['libgit2.so.1.9'] }, 'needs libgit2.so.1.9, which neither the package nor'],
      [
        'a library in a folder that is not searched',
        { needs: ['libinner.so'] },
        'needs libinner.so, which neither the',
      ],
      ['another loader', { loader: '/nix/store/ld-linux-x86-64.so.2' }, 'needs /nix/store/ld-linux-x86-64.so.2, which'],
      ['another processor', { machine: 183 }, 'is made for another processor'],
      [
        'a folder of the build machine',
        { runpath: '$ORIGIN:/home/ci/lib' },
        'searches the folder "/home/ci/lib" outside',
      ],
      ['the folder in which the app is started', { rpath: '$ORIGIN:' }, 'searches the folder "" outside the app'],
      ['a newer C++ interface', { versions: ['CXXABI_1.3.13'] }, 'needs cxxabi 1.3.13, but the oldest promised system'],
      [
        'a newer glibc without a number',
        { versions: ['GLIBC_2.4', 'GLIBC_ABI_DT_RELR'] },
        'needs glibc ABI_DT_RELR, but',
      ],
    ])('reports %s', (_, file, problem) => {
      write('inner/libinner.so', elf({}));
      write('host', elf(file));
      expect(problems()).toEqual([expect.stringContaining(`host ${problem}`)]);
    });

    it('reports a system library whose package is not declared', () => {
      write('studio', elf({ needs: ['libgbm.so.1', 'libasound.so.2', 'libgtk-3.so.0'] }));
      expect(problems('linux-x64', 'libgtk-3-0, libnss3')).toEqual([
        'studio needs libgbm.so.1, which neither the package nor the system provides',
        'studio needs libasound.so.2, which neither the package nor the system provides',
      ]);
    });
  });

  describe('on Windows', () => {
    const runtime = 'resources/studio-preview';
    const problems = (): string[] => nativeDependencyProblems(app, 'win32-x64').problems;

    it('accepts what Windows and the package provide', () => {
      write('Studio.exe', pe({ needs: ['KERNEL32.dll', 'ffmpeg.dll'], delayed: ['WINSPOOL.DRV'] }));
      write('FFmpeg.dll', pe({ needs: ['api-ms-win-crt-heap-l1-1-0.dll', 'api-ms-win-core-synch-l1-2-0.dll'] }));
      write('resources/app.asar.unpacked/sqlite3.node', pe({ delayed: ['node.exe'] }));
      write(`${runtime}/python/python.exe`, pe({ needs: ['VCRUNTIME140.dll'] }));
      write(`${runtime}/python/vcruntime140.dll`, pe({}));
      write(`${runtime}/native-site/pywin32_system32/pywintypes312.dll`, pe({}));
      write(`${runtime}/native-site/win32/win32api.pyd`, pe({ needs: ['VCRUNTIME140.dll', 'pywintypes312.dll'] }));
      // These parts of pywin32 are never used.
      write(`${runtime}/native-site/win32/pythonservice.exe`, pe({ needs: ['VCRUNTIME140.dll'] }));
      write(`${runtime}/native-site/win32comext/mapi/mapi.pyd`, pe({ needs: ['MSVCP140.dll'] }));
      // 64-bit Windows also runs these two 32-bit programs.
      write('resources/elevate.exe', pe({ machine: 0x14c }));
      write('Uninstall Aelix Studio.exe', pe({ machine: 0x14c }));
      expect(problems()).toEqual([]);
    });

    it.each<[string, string, Pe, string]>([
      [
        'the C++ runtime for a program that only Python has it for',
        'host.exe',
        { needs: ['VCRUNTIME140.dll'] },
        'needs VC',
      ],
      [
        'the same for a program beside Python',
        `${runtime}/tool/a.exe`,
        { needs: ['VCRUNTIME140.dll'] },
        'needs VCRUNTIME140',
      ],
      [
        'a missing library that Python needs',
        `${runtime}/native-site/a.pyd`,
        { needs: ['MSVCP140.dll'] },
        'needs MSVCP',
      ],
      [
        'a debug library',
        `${runtime}/python/b.pyd`,
        { needs: ['VCRUNTIME140D.dll'] },
        'needs VCRUNTIME140D.dll, which',
      ],
      [
        'a missing library that is loaded later',
        'host.exe',
        { delayed: ['git2.dll'] },
        'needs git2.dll, which neither',
      ],
      [
        'node.exe for something else than a module',
        'tool.dll',
        { delayed: ['node.exe'] },
        'needs node.exe, which neither',
      ],
      [
        'a module that needs node.exe to start',
        'module.node',
        { needs: ['node.exe'] },
        'needs node.exe, which neither',
      ],
      ['another processor', 'host.exe', { machine: 0xaa64 }, 'is made for another processor'],
      ['a 32-bit program', 'host.exe', { machine: 0x14c }, 'is made for another processor'],
    ])('reports %s', (_, name, file, problem) => {
      write(`${runtime}/python/vcruntime140.dll`, pe({}));
      write(name, pe(file));
      expect(problems()).toEqual([expect.stringContaining(`${name} ${problem}`)]);
    });
  });

  it('ignores the launchers of pip but no other file for another system', () => {
    write('host', elf({}));
    write('python/site-packages/pip/_vendor/distlib/w64-arm.exe', pe({ machine: 0xaa64 }));
    write('python/site-packages/pip/w64.exe', pe({}));
    expect(nativeDependencyProblems(app, 'linux-x64').problems).toEqual([
      'python/site-packages/pip/w64.exe is made for another system',
    ]);
  });

  it('reports a damaged file and an app without native files instead of accepting them', () => {
    write('LICENSE', 'text\n');
    expect(nativeDependencyProblems(app, 'linux-x64').problems).toEqual(['The app has no native file']);
    write('host', elf({ needs: ['libc.so.6'] }).subarray(0, 260));
    expect(nativeDependencyProblems(app, 'linux-x64').problems).toEqual([
      expect.stringMatching(/^host cannot be read: /),
      'The app has no native file',
    ]);
  });

  it('fails as a command when there is a problem', () => {
    const run = () => spawnSync(process.execPath, [checker, app, 'linux-x64', 'libnss3'], { encoding: 'utf8' });
    write('host', elf({ needs: ['libnss3.so'] }));
    expect(run()).toMatchObject({ status: 0, stdout: 'Native files checked: 1\n', stderr: '' });
    write('host', elf({ needs: ['libgbm.so.1'] }));
    expect(run()).toMatchObject({ status: 1, stderr: expect.stringContaining('host needs libgbm.so.1') });
  });

  it.each([
    ['install.md', 'Ubuntu 20.04, Debian 11 or later'],
    ['install.ko-KR.md', 'Ubuntu 20.04·Debian 11 이상'],
  ])('checks for the oldest systems that %s promises', (name, linux) => {
    const guide = readFileSync(join(projectRoot, 'docs/guides/studio', name), 'utf8');
    expect(guide).toMatch(new RegExp(`^\\| macOS +\\| macOS ${oldestSystems.macos.replace('.', '\\.')} `, 'm'));
    // Both of these Linux systems have glibc 2.31 and the C++ library of GCC 10.
    expect(guide).toMatch(new RegExp(`^\\| Linux +\\| ${linux.replaceAll('.', '\\.')}`, 'm'));
    expect(oldestSystems).toMatchObject({ glibc: '2.31', glibcxx: '3.4.28', cxxabi: '1.3.12' });
  });
});
