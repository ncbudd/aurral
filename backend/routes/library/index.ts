import { Hono } from "hono";
import type { AppEnv } from "../../middleware/requestUser.ts";
import albums from "./handlers/albums.ts";
import artists from "./handlers/artists.ts";
import artwork from "./handlers/artwork.ts";
import downloads from "./handlers/downloads.ts";
import files from "./handlers/files.ts";
import libraryIndex from "./handlers/libraryIndex.ts";
import listening from "./handlers/listening.ts";
import matches from "./handlers/matches.ts";
import misc from "./handlers/misc.ts";
import monitoring from "./handlers/monitoring.ts";
import radio from "./handlers/radio.ts";
import replacements from "./handlers/replacements.ts";
import tracks from "./handlers/tracks.ts";

export default new Hono<AppEnv>()
  .route("/", libraryIndex)
  .route("/", replacements)
  .route("/", listening)
  .route("/", artwork)
  .route("/", artists)
  .route("/", matches)
  .route("/", monitoring)
  .route("/", albums)
  .route("/", tracks)
  .route("/", radio)
  .route("/", downloads)
  .route("/", misc)
  .route("/", files);
