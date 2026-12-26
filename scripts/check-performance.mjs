import assert from "node:assert/strict";
import { readManifest, publishHead, readTip, writeRevision } from "../src/repository.mjs";
import { visibleManifest } from "../src/access.mjs";
import { applyDelta } from "../src/svndiff.mjs";
import { bulkReport, ObjectCache } from "../src/bulk.mjs";
import { readRepository } from "../src/read-only.mjs";

const rows = new Map();
let pages = 0;
const storage = {
  async get(key) {
    return Array.isArray(key) ? new Map(key.filter(k => rows.has(k)).map(k => [k, rows.get(k)])) : rows.get(key);
  },
  async put(key, value) {
    if (typeof key === "string") rows.set(key, value);
    else for (const [k,v] of Object.entries(key)) rows.set(k,v);
  },
  async delete(key) { rows.delete(key); },
  async list({start, startAfter, end, limit}) {
    pages++;
    const keys = [...rows.keys()].sort().filter(k => (start ? k >= start : k > startAfter) && k < end);
    return new Map(keys.slice(0,limit).map(k => [k,rows.get(k)]));
  },
};
const head = {id:"test",uuid:"demo",latest:3000};
const metadata = {date:"2026-01-01T00:00:00Z",author:"author"};
for (let n = 0; n <= head.latest + 1; n++) {
  await writeRevision(storage, head.id, n, {...metadata,log:"revision "+n},
    [{name:"a",node:{name:"a",key:String(n)}}]);
}
const manifest = await readManifest(storage, head);
assert.equal(pages,24);
assert.equal(manifest.revisions.at(-1).files[0].key,"3000");
assert.equal(manifest.revisions[2].files[0].key,"2");
assert.equal(await readManifest(storage, head, manifest), manifest);
assert.equal(pages,24);
const next = await readManifest(storage,{...head,latest:3001},manifest);
assert.equal(pages,25);
assert.equal(next.revisions.at(-1).files[0].key,"3001");
assert.equal(manifest.revisions.at(-1).files[0].key,"3000");
assert.deepEqual(visibleManifest(next,{restricted:true,read:()=>false}).revisions.at(-1).files,[]);
assert.equal(next.revisions.at(-1).files.length,1);

const log = async (start,end) => {
  const request = new Request("https://example.org/svn/test/!svn/rvr/3000",{
    method:"REPORT", body:`<S:log-report><S:start-revision>${start}</S:start-revision><S:end-revision>${end}</S:end-revision><S:limit>1</S:limit><S:path></S:path></S:log-report>`,
  });
  const result = await readRepository(request,manifest,null,null,"/svn/test",{read:()=>true});
  assert.equal(result.status,200);
  return (await result.text()).match(/revision \d+/g);
};
assert.deepEqual(await log(0,3000),["revision 1"]);
assert.deepEqual(await log(3000,0),["revision 3000"]);

const many = Array.from({length:2500},(_,i)=>({name:"文件"+i,key:"例".repeat(12)}));
await publishHead(storage,head,many);
const published = await storage.get("repository");
assert.ok(published.blocks > 1);
assert.deepEqual((await readTip(storage,published)).files,many);
const tail = {...published,latest:3001};
await publishHead(storage,tail,[]);
assert.equal((await readTip(storage,tail)).files.at(-1).key,"3001");
await publishHead(storage,{...published,latest:3064},[]);
assert.equal(await readTip(storage,published),null);
assert.equal(rows.has("tip:1"),false);

let reads = 0;
const cache = new ObjectCache();
const bucket = { get:async () => { reads++; return new Response("immutable"); } };
for (let i=0;i<2;i++) assert.equal(await (await cache.get(bucket,"key")).text(),"immutable");
assert.equal(reads,1);
console.log("Revision paging, checkpoint, log limits, isolation and cache checks passed");

// Bulk and fallback reports must expose the same authorized paths.
const access = { restricted:true, read:name => name !== "secret" };
async function checkout(size, bulk, count = 1) {
  const request = new Request("https://example.org/svn/test/!svn/me", {
    method:"REPORT",
    body:`<S:update-report xmlns:S="svn:" send-all="${bulk}"><S:src-path>/svn/test</S:src-path>
      <S:target-revision>0</S:target-revision><S:depth>infinity</S:depth>
      <S:entry rev="0" start-empty="true"/></S:update-report>`,
  });
  const files = Array.from({length:count}, (_,i) => ({name:"file"+i, key:"key"+i, size}));
  files.push({name:"secret",key:"hidden",size});
  const data = visibleManifest({uuid:"test",revisions:[{...metadata,files}]},access);
  const keys = [];
  const response = await readRepository(request,data,async key => {
    keys.push(key);
    return new Response(new Uint8Array(size));
  },null,"/svn/test",access);
  assert.equal(response.status,200);
  const body = await response.text();
  assert.ok(!body.includes("secret"));
  assert.match(body,/inline-props="true"/);
  assert.equal(body.includes('send-all="true"'),keys.length > 0);
  assert.equal((body.match(/<S:txdelta>/g) ?? []).length, keys.length);
  return keys;
}
assert.deepEqual(await checkout(0,true,7),Array.from({length:7},(_,i)=>"key"+i));
assert.deepEqual(await checkout(5,false),[]);
assert.deepEqual(await checkout(256*1024+1,true),["key0"]);
assert.deepEqual(await checkout(1,true,1001),[]);
console.log("Bulk, fallback and folder permission checks passed");

// Force irregular R2 chunk boundaries and check each reconstructed file.
const payloads = [0, 7, 65536, 65537, 150000, 256*1024, 256*1024+1, 2*1024*1024+3, 11].map(
  length => Uint8Array.from({length}, (_,i) => i % 251));
const files = payloads.map((bytes,key) => ({key,size:bytes.length}));
const response = bulkReport("\0".repeat(files.length), files, key => {
  const bytes = payloads[key];
  return new Response(new ReadableStream({
    start(controller) {
      for (let i=0; i<bytes.length; i+=77777) controller.enqueue(bytes.subarray(i,i+77777));
      controller.close();
    },
  }));
});
const deltas = [...(await response.text()).matchAll(/<S:txdelta>([^<]+)<\/S:txdelta>/g)];
assert.equal(deltas.length,payloads.length);
for (const [i, match] of deltas.entries()) {
  const decoded = applyDelta(Buffer.from(match[1],"base64"), new Uint8Array());
  assert.deepEqual(decoded,payloads[i]);
}
console.log("Mixed file streaming and binary round-trip checks passed");
