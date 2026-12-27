import path from 'node:path';

/** The Studio logger stores one file per local calendar day under Electron's log directory. */
export async function studioLogFile(app, date = new Date()) {
  const directory = await app.evaluate(({ app }) => app.getPath('logs'));
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return path.join(directory, year, month, day, `${year}-${month}-${day}.log`);
}
