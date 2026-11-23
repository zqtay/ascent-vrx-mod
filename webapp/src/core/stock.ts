import { parseImage, readPartition, readUbifsFile } from "./firmware";
import { STOCK, type StockScripts, verifyStock } from "./recipes";

export interface LoadedFirmware { fileName: string; version: string; stock: StockScripts }

/** Extracts and verifies the two stock scripts from the official firmware image. */
export async function loadFirmware(fileName: string, data: Uint8Array): Promise<LoadedFirmware> {
  const img = parseImage(data);
  const usrData = readPartition(img, "usr_data0");
  const stock: StockScripts = {
    gndRun: await readUbifsFile(usrData, STOCK.gndRun.imagePath),
    syncCfg: await readUbifsFile(usrData, STOCK.syncCfg.imagePath),
  };
  await verifyStock(stock);
  return { fileName, version: img.version, stock };
}
