// Ids for new rows. Full UUIDs: table ids are unique across everyone, not per person (the
// 8-character ids made before the tables stay as they are).
import { randomUUID } from "node:crypto";

export const newId = () => randomUUID();
