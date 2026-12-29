/**
 * Checks that every program and library of an installed Studio finds what it needs on the oldest systems that the
 * install guide promises.
 *
 * A build machine has more libraries than a user's computer, so an app that starts there can still fail elsewhere. The
 * native files are only read here, never started. Archives are not opened, because native modules lie beside them.
 */
const fs = require('node:fs');
const path = require('node:path');
const { oldestSystems } = require('../../../scripts/studio-preview/baseline.json');

const TARGETS = {
  'darwin-arm64': { format: 'macho', arch: 'arm64' },
  'darwin-x64': { format: 'macho', arch: 'x64' },
  'linux-arm64': { format: 'elf', arch: 'arm64' },
  'linux-x64': { format: 'elf', arch: 'x64' },
  'win32-x64': { format: 'pe', arch: 'x64' },
};

const words = (list) => list.trim().split(/\s+/);

/**
 * What a Linux package may leave to the system: the declared package, and the libraries that it brings with it on
 * Ubuntu 20.04, 22.04 and 24.04 and on Debian 11 to 13. Every installation has those under "system".
 */
const LINUX_LIBRARIES = {
  system: words(`/lib64/ld-linux-x86-64.so.2 /lib/ld-linux-aarch64.so.1 ld-linux-x86-64.so.2 ld-linux-aarch64.so.1
    libc.so.6 libcrypt.so.1 libdl.so.2 libgcc_s.so.1 libm.so.6 libpthread.so.0 librt.so.1 libudev.so.1 libutil.so.1
    libz.so.1`),
  'libgtk-3-0': words(`libX11.so.6 libXcomposite.so.1 libXdamage.so.1 libXext.so.6 libXfixes.so.3 libXrandr.so.2
    libatk-1.0.so.0 libatk-bridge-2.0.so.0 libcairo.so.2 libcups.so.2 libdbus-1.so.3 libexpat.so.1 libgio-2.0.so.0
    libglib-2.0.so.0 libgobject-2.0.so.0 libgtk-3.so.0 libpango-1.0.so.0 libstdc++.so.6 libxcb.so.1
    libxkbcommon.so.0`),
  'libatspi2.0-0': ['libatspi.so.0'],
  libnss3: ['libnspr4.so', 'libnss3.so', 'libnssutil3.so', 'libsmime3.so'],
  libgbm1: ['libgbm.so.1'],
  'libasound2t64 | libasound2': ['libasound.so.2'],
};

/** Frameworks and libraries of macOS that Studio's files need to start. macOS 13 has all of them. */
const MACOS_LIBRARIES = new Set(
  words(`AVFoundation Accelerate Accessibility AppKit ApplicationServices AudioToolbox AudioUnit AuthenticationServices
    CFNetwork Carbon Cocoa CoreAudio CoreBluetooth CoreData CoreFoundation CoreGraphics CoreImage CoreLocation CoreMIDI
    CoreML CoreMedia CoreServices CoreText CoreVideo CoreWLAN CryptoTokenKit DiskArbitration ForceFeedback Foundation
    GameController IOBluetooth IOKit IOSurface ImageCaptureCore LocalAuthentication MediaAccessibility MediaPlayer Metal
    MetalKit OpenDirectory OpenGL Quartz QuartzCore Security SecurityInterface ServiceManagement StoreKit
    SystemConfiguration UniformTypeIdentifiers VideoToolbox Vision
    libSystem.B.dylib libbsm.0.dylib libbz2.1.0.dylib libc++.1.dylib libcups.2.dylib libedit.3.dylib libffi.dylib
    libiconv.2.dylib libncurses.5.4.dylib libobjc.A.dylib libpanel.5.4.dylib libpmenergy.dylib libpmsample.dylib
    libresolv.9.dylib libsandbox.1.dylib libz.1.dylib`)
);

/** Libraries of Windows 10 that Studio's files import. The Visual C++ runtime is not one of them. */
const WINDOWS_LIBRARIES = new Set(
  words(`aclui activeds advapi32 bcrypt bcryptprimitives bthprops.cpl cabinet cfgmgr32 comctl32 comdlg32 credui crypt32
    d3d11 d3d12 d3d9 dbghelp dcomp dhcpcsvc dsound dwmapi dwrite dxgi fontsub gdi32 gdiplus hid imm32 iphlpapi kernel32
    lz32 mf mfplat mfreadwrite mmdevapi mpr msi msimg32 msvcrt mswsock ncrypt netapi32 ntdll odbc32 ole32 oleacc
    oleaut32 oledlg pdh powrprof propsys psapi query rasapi32 rpcrt4 secur32 setupapi shell32 shlwapi uiautomationcore
    urlmon user32 userenv uxtheme version wevtapi winhttp wininet winmm winspool.drv wintrust winusb ws2_32 wtsapi32
    api-ms-win-core-handle-l1-1-0 api-ms-win-core-path-l1-1-0 api-ms-win-core-realtime-l1-1-1
    api-ms-win-core-synch-l1-2-0 api-ms-win-core-winrt-l1-1-0 api-ms-win-core-winrt-string-l1-1-0
    api-ms-win-power-base-l1-1-0 api-ms-win-shcore-scaling-l1-1-1`).map((name) =>
    name.includes('.') ? name : `${name}.dll`
  )
);
/** The Universal C Runtime, a part of Windows 10. */
const WINDOWS_C_RUNTIME = /^api-ms-win-crt-[a-z]+-l1-1-0\.dll$/;

/** pip copies these launchers next to scripts that it installs, for each system and processor. */
const PIP_LAUNCHERS = /(^|\/)pip\/_vendor\/distlib\/[tw](32|64|64-arm)\.exe$/;
/** electron-builder's helper and the uninstaller are 32-bit programs, which 64-bit Windows runs. */
const WINDOWS_32_BIT = /^(resources\/elevate|Uninstall [^/]+)\.exe$/;
/** Parts of pywin32 that Aelix neither starts nor loads: its editor, its service host and the mail interface. */
const UNUSED_PYWIN32 =
  /\/native-site\/(pythonwin\/Pythonwin\.exe|win32\/pythonservice\.exe|win32comext\/mapi\/(exchange|mapi)\.pyd)$/;
/** Search paths inside the app start with one of these. */
const OWN_SEARCH_PATH = /^(\$ORIGIN|@loader_path|@executable_path)(\/|$)/;
/** Folders of the machines where Tcl (for the bundled Python) and Pillow were built. Nothing is needed from there. */
const FOREIGN_SEARCH_PATHS = new Set(['/tools/deps/lib', '/Users/runner/work/Pillow/Pillow/build/deps/darwin/lib']);

function text(data, start) {
  const end = data.indexOf(0, start);
  if (end < start) throw new RangeError('a name has no end');
  return data.toString('utf8', start, end);
}

/*
 * Each reader returns one description for each processor that a file is made for. The file needs the libraries in
 * `needs` to start. It also starts without those in `later`: they are optional, or loaded at the first call.
 */

function readMachO(data) {
  // A universal file is a list of complete files, one for each processor.
  if (data.readUInt32BE(0) === 0xcafebabe) {
    return Array.from({ length: data.readUInt32BE(4) }, (_, index) =>
      readMachOSlice(data, data.readUInt32BE(16 + index * 20))
    );
  }
  return [readMachOSlice(data, 0)];
}

function readMachOSlice(data, start) {
  if (data.readUInt32LE(start) !== 0xfeedfacf) throw new Error('unknown kind of Mach-O file');
  const arch = { 0x1000007: 'x64', 0x100000c: 'arm64' }[data.readUInt32LE(start + 4)];
  const program = data.readUInt32LE(start + 12) === 2;
  const file = { arch, program, needs: [], later: [], searchPaths: [], versions: [] };
  let command = start + 32;
  for (let left = data.readUInt32LE(start + 16); left > 0; left -= 1) {
    const kind = data.readUInt32LE(command);
    const name = () => text(data, command + data.readUInt32LE(command + 8));
    // LC_LOAD_DYLIB, LC_LAZY_LOAD_DYLIB, LC_REEXPORT_DYLIB and LC_LOAD_UPWARD_DYLIB
    if ([0xc, 0x20, 0x8000001f, 0x80000023].includes(kind)) file.needs.push(name());
    // LC_LOAD_WEAK_DYLIB
    if (kind === 0x80000018) file.later.push(name());
    // LC_RPATH
    if (kind === 0x8000001c) file.searchPaths.push(name());
    // LC_VERSION_MIN_MACOSX and LC_BUILD_VERSION
    if (kind === 0x24 || kind === 0x32) {
      const version = data.readUInt32LE(command + (kind === 0x24 ? 8 : 12));
      file.versions.push([
        'macos',
        [version >>> 16, (version >>> 8) & 255, version & 255].join('.').replace(/\.0$/, ''),
      ]);
    }
    command += data.readUInt32LE(command + 4);
  }
  return file;
}

function readElf(data) {
  if (data[4] !== 2 || data[5] !== 1) throw new Error('unknown kind of ELF file');
  const number = (at) => Number(data.readBigUInt64LE(at));
  const arch = { 62: 'x64', 183: 'arm64' }[data.readUInt16LE(18)];
  const file = { arch, needs: [], later: [], searchPaths: [], versions: [] };
  const headers = Array.from(
    { length: data.readUInt16LE(56) },
    (_, index) => number(32) + index * data.readUInt16LE(54)
  );
  const segments = (kind) => headers.filter((at) => data.readUInt32LE(at) === kind);
  // PT_INTERP names the program that loads this one.
  for (const at of segments(3)) file.needs.push(text(data, number(at + 8)));
  // PT_DYNAMIC. A program without it needs no library.
  const [dynamic] = segments(2);
  if (dynamic === undefined) return [file];
  // Tables are named by their address in memory. The PT_LOAD segments say which part of the file goes where.
  const place = (address) => {
    const at = segments(1).find(
      (load) => address >= number(load + 16) && address < number(load + 16) + number(load + 32)
    );
    if (at === undefined) throw new RangeError('a table lies outside the file');
    return address - number(at + 16) + number(at + 8);
  };
  const entries = [];
  for (let at = number(dynamic + 8); number(at) !== 0; at += 16) entries.push([number(at), number(at + 8)]);
  const values = (tag) => entries.filter(([key]) => key === tag).map(([, value]) => value);
  const strings = place(values(5)[0]);
  // DT_NEEDED, then DT_RPATH and DT_RUNPATH
  file.needs.push(...values(1).map((value) => text(data, strings + value)));
  const searchPaths = [...values(15), ...values(29)].map((value) => text(data, strings + value));
  file.searchPaths = searchPaths.filter(Boolean).flatMap((list) => list.split(':'));
  // DT_VERNEED and DT_VERNEEDNUM: for each library, the versions of its functions that this file uses
  let library = values(0x6ffffffe).map(place)[0];
  for (let left = values(0x6fffffff)[0] ?? 0; left > 0; left -= 1) {
    let version = library + data.readUInt32LE(library + 8);
    for (let more = data.readUInt16LE(library + 2); more > 0; more -= 1) {
      // A name without a number, such as GLIBC_ABI_DT_RELR, counts as newer than every number.
      const name = /^(GLIBC|GLIBCXX|CXXABI)_(.+)$/.exec(text(data, strings + data.readUInt32LE(version + 8)));
      // A file also starts without the versions that it marks as weak.
      if (name && !(data.readUInt16LE(version + 4) & 2)) file.versions.push([name[1].toLowerCase(), name[2]]);
      version += data.readUInt32LE(version + 12);
    }
    library += data.readUInt32LE(library + 12);
  }
  return [file];
}

function readPe(data) {
  const header = data.readUInt32LE(60);
  if (data.toString('latin1', header, header + 4) !== 'PE\0\0') throw new Error('unknown kind of Windows file');
  const arch = { 0x8664: 'x64', 0xaa64: 'arm64', 0x14c: 'ia32' }[data.readUInt16LE(header + 4)];
  const file = { arch, needs: [], later: [], searchPaths: [], versions: [] };
  const optional = header + 24;
  const directories = optional + (data.readUInt16LE(optional) === 0x20b ? 112 : 96);
  const sections = Array.from(
    { length: data.readUInt16LE(header + 6) },
    (_, index) => optional + data.readUInt16LE(header + 20) + index * 40
  );
  const place = (address) => {
    const at = sections.find((section) => {
      const start = data.readUInt32LE(section + 12);
      return address >= start && address < start + data.readUInt32LE(section + 16);
    });
    if (at === undefined) throw new RangeError('a table lies outside the file');
    return address - data.readUInt32LE(at + 12) + data.readUInt32LE(at + 20);
  };
  // The import table, and the table of imports that are only loaded at the first call
  for (const [names, directory, size, name] of [
    [file.needs, 1, 20, 12],
    [file.later, 13, 32, 4],
  ]) {
    const known = directory < data.readUInt32LE(directories - 4);
    const table = known ? data.readUInt32LE(directories + directory * 8) : 0;
    if (!table) continue;
    for (let at = place(table); data.readUInt32LE(at + name) !== 0; at += size) {
      names.push(text(data, place(data.readUInt32LE(at + name))));
    }
  }
  return [file];
}

const READERS = { macho: readMachO, elf: readElf, pe: readPe };

function nativeFormat(file) {
  const start = Buffer.alloc(4);
  const handle = fs.openSync(file, 'r');
  try {
    fs.readSync(handle, start, 0, 4, 0);
  } finally {
    fs.closeSync(handle);
  }
  const magic = start.readUInt32BE(0);
  if (magic === 0x7f454c46) return 'elf';
  if ([0xcffaedfe, 0xcefaedfe, 0xcafebabe, 0xcafebabf].includes(magic)) return 'macho';
  return magic >>> 16 === 0x4d5a ? 'pe' : undefined;
}

function filesBelow(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return filesBelow(file);
    return entry.isFile() ? [file] : [];
  });
}

const compareVersions = (left, right) => left.localeCompare(right, 'en', { numeric: true });
const folder = (file) => path.posix.dirname(file.name);
/** The bundled Python, and the Host with its Node.js, only load files from their own part of the app. */
const part = (file) => /(^|\/)(studio-preview|bundled-aioncore)\//.exec(file.name)?.[2];

/** Each finder says whether a file of the package finds a library, which it needs to start or only later. */
const FINDERS = {
  macho({ files, inPackage }) {
    const programs = (file) => files.filter((other) => other.program && part(other) === part(file));
    // @loader_path is the folder of the file with this name in it, @executable_path that of the running program.
    const places = (name, holder) => {
      if (name.startsWith('@loader_path/')) return [name.replace('@loader_path', folder(holder))];
      if (!name.startsWith('@executable_path/')) return [];
      const starters = holder.program ? [holder] : programs(holder);
      return starters.map((program) => name.replace('@executable_path', folder(program)));
    };
    return (file, need, atStart) => {
      if (/^\/(usr\/lib|System\/Library)\//.test(need)) {
        const [, framework] = /^\/System\/Library\/Frameworks\/([^/]+)\.framework\//.exec(need) ?? [];
        return !atStart || MACOS_LIBRARIES.has(framework ?? need.replace('/usr/lib/', ''));
      }
      if (!need.startsWith('@rpath/')) return places(need, file).some(inPackage);
      return [file, ...programs(file)]
        .flatMap((holder) => holder.searchPaths.flatMap((searchPath) => places(`${searchPath}/`, holder)))
        .some((place) => inPackage(need.replace('@rpath', place)));
    };
  },
  elf({ inPackage, declared }) {
    const packages = ['system', ...declared.split(',').map((name) => name.trim())];
    const system = new Set(packages.flatMap((name) => LINUX_LIBRARIES[name] ?? []));
    return (file, need) => {
      const own = need.includes('/') ? [need] : file.searchPaths.map((searchPath) => `${searchPath}/${need}`);
      const places = own.filter((name) => name.startsWith('$ORIGIN/'));
      return system.has(need) || places.some((name) => inPackage(name.replace('$ORIGIN', folder(file))));
    };
  },
  pe({ files }) {
    const names = new Set(files.map((file) => file.name.toLowerCase()));
    return (file, need, atStart) => {
      const name = need.toLowerCase();
      if (WINDOWS_LIBRARIES.has(name) || WINDOWS_C_RUNTIME.test(name)) return true;
      // The running app itself takes the place of node.exe when a native module calls it for the first time.
      if (name === 'node.exe') return !atStart && file.name.endsWith('.node');
      // The bundled Python also finds libraries beside python.exe, and those of pywin32.
      const [runtime] = file.name.endsWith('.exe') ? [] : (/^resources\/studio-preview\//.exec(file.name) ?? []);
      const folders = [
        folder(file),
        ...(runtime ? [`${runtime}python`, `${runtime}native-site/pywin32_system32`] : []),
      ];
      return folders.some((place) => names.has(path.posix.join(place, name).toLowerCase()));
    };
  },
};

/**
 * Lists what native files of an installed app need and neither the package nor the oldest promised system has.
 *
 * `declared` is the "Depends" field of the Linux package.
 */
function nativeDependencyProblems(app, target, declared = '') {
  const { format, arch } = TARGETS[target];
  const root = fs.realpathSync(app);
  const files = [];
  const problems = [];
  for (const file of filesBelow(root)) {
    const name = path.relative(root, file).split(path.sep).join('/');
    const found = nativeFormat(file);
    if (!found || PIP_LAUNCHERS.test(name)) continue;
    if (found !== format) {
      problems.push(`${name} is made for another system`);
      continue;
    }
    try {
      const wanted = format === 'pe' && WINDOWS_32_BIT.test(name) ? [arch, 'ia32'] : [arch];
      const slice = READERS[format](fs.readFileSync(file)).find((candidate) => wanted.includes(candidate.arch));
      if (slice) files.push({ ...slice, name });
      else problems.push(`${name} is made for another processor`);
    } catch (error) {
      problems.push(`${name} cannot be read: ${error.message}`);
    }
  }
  if (!files.length) problems.push('The app has no native file');
  const inPackage = (name) => {
    try {
      return fs.realpathSync(path.join(root, name)).startsWith(root + path.sep);
    } catch {
      return false;
    }
  };
  const finds = FINDERS[format]({ files, inPackage, declared });
  for (const file of files) {
    for (const [system, oldest] of Object.entries(oldestSystems)) {
      const versions = file.versions.filter(([name]) => name === system).map(([, version]) => version);
      const newest = versions.toSorted(compareVersions).at(-1);
      if (newest && compareVersions(newest, oldest) > 0) {
        problems.push(`${file.name} needs ${system} ${newest}, but the oldest promised system has ${oldest}`);
      }
    }
    const needs = new Set(UNUSED_PYWIN32.test(file.name) ? [] : [...file.needs, ...file.later]);
    for (const need of needs) {
      if (!finds(file, need, file.needs.includes(need)))
        problems.push(`${file.name} needs ${need}, which neither the package nor the system provides`);
    }
    for (const searchPath of new Set(file.searchPaths)) {
      // An empty or relative path means the folder in which the user starts the app.
      if (!OWN_SEARCH_PATH.test(searchPath) && !FOREIGN_SEARCH_PATHS.has(searchPath)) {
        problems.push(`${file.name} searches the folder "${searchPath}" outside the app`);
      }
    }
  }
  if (format === 'macho') {
    // macOS does not open an app on a system that is older than the one named here.
    const info = fs.readFileSync(path.join(root, 'Contents/Info.plist'), 'utf8');
    const named = /<key>LSMinimumSystemVersion<\/key>\s*<string>(.*)<\/string>/.exec(info)?.[1];
    if (named !== oldestSystems.macos) {
      problems.push(`Info.plist names macos ${named} as the oldest system instead of ${oldestSystems.macos}`);
    }
  }
  return { checked: files.length, problems };
}

module.exports = { nativeDependencyProblems };

if (require.main === module) {
  const { checked, problems } = nativeDependencyProblems(...process.argv.slice(2));
  console.log(`Native files checked: ${checked}`);
  for (const problem of problems) console.error(problem);
  process.exitCode = problems.length ? 1 : 0;
}
