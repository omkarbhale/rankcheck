// WP2: reads the friend's sheet and writes the filled copy without touching the original.
import { rename, rm, writeFile } from 'node:fs/promises';
import type { WorkbookIO } from '../contracts/index.ts';
import { WorkbookLockedError } from '../contracts/index.ts';
import { loadWorkbook } from './exceljs-fixes.ts';
import { inspect, readRows, sheetNamed } from './read.ts';
import { fillSheet } from './write.ts';

export { domainOf } from './domain.ts';

/** `rename` is replaceable so that tests can simulate a locked target on any platform. */
export function createWorkbookIO(fs: { rename: typeof rename } = { rename }): WorkbookIO {
  return {
    inspect,
    readRows,
    async writeFilled(inputBytes, sheet, map, results, cfg, outPath) {
      const workbook = await loadWorkbook(inputBytes);
      fillSheet(sheetNamed(workbook, sheet), map, results, cfg);
      const bytes = new Uint8Array(await workbook.xlsx.writeBuffer());

      const temporary = `${outPath}.tmp`;
      try {
        await writeFile(temporary, bytes, { flush: true });
        await fs.rename(temporary, outPath);
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {});
        const { code } = error as NodeJS.ErrnoException;
        if (code === 'EBUSY' || code === 'EPERM') throw new WorkbookLockedError(outPath, { cause: error });
        throw error;
      }
    },
  };
}

export const workbookIO: WorkbookIO = createWorkbookIO();
