import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import { isSameSearchSong } from "../../frontend/src/utils/sameSong.ts";

const same = (title: string, artistName: string, otherTitle: string, otherArtist: string) =>
  isSameSearchSong({ title, artistName }, { title: otherTitle, artistName: otherArtist });

test("a search result plays only the song it names", () => {
  assert.equal(same("Run", "Kate Bush", "Running Up That Hill", "Kate Bush"), false);
  assert.equal(same("Running Up That Hill", "Kate Bush", "Running", "Kate Bush"), false);
  assert.equal(same("Hello", "Adele", "Hello", ""), false);
  assert.equal(same("Alive", "Sia", "Alive", "Asia"), false);
  assert.equal(same("Alive", "Sia", "Alive (Live)", "Sia"), true);
  assert.equal(
    same("Go Your Own Way", "Fleetwood Mac", "Go Your Own Way - 2004 Remaster", "Fleetwood Mac"),
    true,
  );
  assert.equal(same("Hurt", "Johnny Cash", "Hurt - Live", "Johnny Cash"), false);
  assert.equal(same("Déjà Vu", "Beyoncé", "Deja Vu", "Beyonce & JAY-Z"), true);
  assert.equal(same("夜に駆ける", "YOASOBI", "夜に駆ける", "YOASOBI"), true);
});
