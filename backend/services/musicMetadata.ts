import { openAsBlob } from "node:fs";
import type { IAudioMetadata, IOptions, IPicture } from "music-metadata";

let ready: Promise<typeof import("music-metadata")> | undefined;
const load = () => (ready ??= import("music-metadata"));

// Some M4A files end their tags with a note (a `uuid` box) that claims a few bytes more than its parent
// has. Players skip it, music-metadata refuses the whole file. Boxes that hold no music or tags are read
// again with the length that fits; the file stays as it is. Anything else, such as audio data cut
// short, stays an error.
const LONG_BOX = /^Atom '(?:uuid|free|skip)' at offset (\d+) exceeds remaining bytes: \d+ > (\d+)$/;
const MAX_LONG_BOXES = 4;

async function parseWithLongBoxes(filePath: string, options: IOptions | undefined, first: unknown) {
  const { parseBlob } = await load();
  let blob = await openAsBlob(filePath);
  let error = first;
  for (let fixed = 0; fixed < MAX_LONG_BOXES; fixed++) {
    const [, offset, fits] = LONG_BOX.exec(error instanceof Error ? error.message : "") ?? [];
    if (!offset || !fits) break;
    const start = Number(offset);
    const length = new DataView(new ArrayBuffer(4));
    length.setUint32(0, Number(fits));
    blob = new Blob([blob.slice(0, start), length.buffer, blob.slice(start + 4)]);
    try {
      return await parseBlob(blob, options);
    } catch (next) {
      error = next;
    }
  }
  throw first;
}

// A broken tag at the end of a file, such as an APEv2 header with no items
// before the ID3v1 trailer (#2425), makes music-metadata throw although the
// audio and its leading tags are fine. Read those instead.
export async function parseFile(filePath: string, options?: IOptions): Promise<IAudioMetadata> {
  const { parseFile: parse } = await load();
  try {
    return await parse(filePath, options);
  } catch (error) {
    if (error instanceof Error && LONG_BOX.test(error.message)) {
      return parseWithLongBoxes(filePath, options, error);
    }
    if (options?.skipPostHeaders) throw error;
    return parse(filePath, { ...options, skipPostHeaders: true }).catch(() => {
      throw error;
    });
  }
}

export async function selectCover(pictures?: IPicture[]): Promise<IPicture | null> {
  return (await load()).selectCover(pictures);
}
