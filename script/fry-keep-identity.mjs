// After taking upstream's package.json / package-lock.json during a sync,
// put the fork's name, version and private flag back.
// usage: node script/fry-keep-identity.mjs <fork-package.json>
import { readFileSync, writeFileSync } from "node:fs";

const fork = JSON.parse(readFileSync(process.argv[2], "utf8"));
const patch = (file, fn) => {
  const j = JSON.parse(readFileSync(file, "utf8"));
  fn(j);
  writeFileSync(file, JSON.stringify(j, null, 2) + "\n");
};
patch("package.json", (j) => {
  j.name = fork.name;
  j.version = fork.version;
  j.private = fork.private;
  j.scripts = { ...j.scripts, ...fork.scripts };
});
patch("package-lock.json", (j) => {
  j.name = fork.name;
  j.version = fork.version;
  if (j.packages?.[""]) {
    j.packages[""].name = fork.name;
    j.packages[""].version = fork.version;
  }
});
