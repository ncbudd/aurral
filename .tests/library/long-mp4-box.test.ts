import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, test } from "vite-plus/test";
import { parseFile } from "../../backend/services/musicMetadata.ts";

const dir = await mkdtemp(path.join(tmpdir(), "aurral-long-box-"));
afterAll(() => rm(dir, { recursive: true, force: true }));

const box = (name: string, parts: Buffer[], claimsExtra = 0) => {
  const body = Buffer.concat(parts);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length + claimsExtra);
  header.write(name, 4, "latin1");
  return Buffer.concat([header, body]);
};

/** An M4A with a title, and the given box at the end of its tags. */
function m4a(last: Buffer, mdatClaimsExtra = 0) {
  const timing = Buffer.alloc(100);
  timing.writeUInt32BE(1000, 12); // units per second
  timing.writeUInt32BE(5000, 16); // five seconds
  const title = box("data", [Buffer.from([0, 0, 0, 1, 0, 0, 0, 0]), Buffer.from("Climb")]);
  const handler = Buffer.concat([Buffer.alloc(8), Buffer.from("mdirappl"), Buffer.alloc(9)]);
  const meta = box("meta", [
    Buffer.alloc(4),
    box("hdlr", [handler]),
    box("ilst", [box("\u00a9nam", [title])]),
  ]);
  return Buffer.concat([
    box("ftyp", [Buffer.from("M4A \0\0\0\0M4A isom", "latin1")]),
    box("moov", [box("mvhd", [timing]), box("udta", [meta, last])]),
    box("mdat", [Buffer.alloc(64)], mdatClaimsExtra),
  ]);
}

async function write(name: string, contents: Buffer) {
  const file = path.join(dir, name);
  await writeFile(file, contents);
  return file;
}

test("a note that claims more bytes than its parent has does not hide the song", async () => {
  const contents = m4a(box("uuid", [Buffer.alloc(40, 7)], 16));
  const file = await write("long-note.m4a", contents);
  assert.equal((await parseFile(file)).common.title, "Climb");
  assert.equal(
    (await parseFile(file, { skipCovers: true, duration: false })).common.title,
    "Climb",
  );
  assert.deepEqual(await readFile(file), contents);
});

test("a song whose audio is cut short stays an error", async () => {
  const file = await write("cut-short.m4a", m4a(box("uuid", [Buffer.alloc(40, 7)]), 500));
  await assert.rejects(parseFile(file), /mdat/);
  const both = await write("both.m4a", m4a(box("uuid", [Buffer.alloc(40, 7)], 16), 500));
  await assert.rejects(parseFile(both), /uuid/);
});

test("a healthy file reads as before", async () => {
  const file = await write("healthy.m4a", m4a(box("uuid", [Buffer.alloc(40, 7)])));
  assert.equal((await parseFile(file)).common.title, "Climb");
});
