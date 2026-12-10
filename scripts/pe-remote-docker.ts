#!/usr/bin/env node
import { main } from "../src/remoteDocker/cli.ts";

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
