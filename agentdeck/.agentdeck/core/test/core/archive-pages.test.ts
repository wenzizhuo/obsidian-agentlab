import { resumeView } from "../../src/core/resume.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { paginateArchive, expandArchive } from "../../src/core/history.js";

test("paged history preserves order, tail and replay evidence and checks page bytes", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(),"deck-pages-")));
  try {
    const lines = Array.from({length:201}, (_,i) => "> - [History](<file:///x/"+i.toString(16).padStart(64,"0")+".md>)");
    const index = lines.join("\n");
    const paged = paginateArchive(root,"sample",index,"History");
    assert.deepEqual(resumeView("<!-- ad:archive -->\n"+paged+"\n<!-- /ad:archive -->").history,
      {volumes:201, via:"tasks history"});
    assert.equal(paginateArchive(root,"sample",paged,"History"),paged);
    assert.equal(expandArchive(root,"sample",paged), index);
    writeFileSync(fileURLToPath(/<(file:.*?\.index\.md)>/.exec(paged)![1]!),"broken");
    assert.throws(() => expandArchive(root,"sample",paged),/checksum/);
  } finally { rmSync(root,{recursive:true, force:true}); }
});
