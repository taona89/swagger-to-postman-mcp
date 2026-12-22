// Reporter for node:test that writes Allure results, one JSON file per test, to allure-results/.
// Used by CI next to the normal output: npm run test:allure
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const OUT = "allure-results";

export default async function* allureReporter(source) {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });

  for await (const { type, data } of source) {
    if (type !== "test:pass" && type !== "test:fail") continue;
    if (data.details?.type === "suite") continue;

    const suite = data.file ? path.basename(data.file, ".test.js") : "tests";
    const stop = Date.now();
    const error = data.details?.error?.cause ?? data.details?.error;
    const result = {
      uuid: randomUUID(),
      historyId: createHash("md5").update(`${suite}:${data.name}`).digest("hex"),
      name: data.name,
      fullName: `${suite}: ${data.name}`,
      status: data.skip !== undefined ? "skipped" : type === "test:pass" ? "passed" : "failed",
      statusDetails: type === "test:fail" ? { message: String(error?.message ?? error), trace: error?.stack } : {},
      stage: "finished",
      start: Math.round(stop - (data.details?.duration_ms ?? 0)),
      stop,
      labels: [
        { name: "suite", value: suite },
        { name: "framework", value: "node:test" },
        { name: "language", value: "javascript" },
      ],
    };
    fs.writeFileSync(path.join(OUT, `${result.uuid}-result.json`), JSON.stringify(result));
  }
  yield "";
}
