import { expect, test } from "bun:test";
import { StickyRouter, deriveStickyKey } from "../src/core/3-router/sticky-router";
import { EwmaScorer } from "../src/core/3-router/ewma-scorer";
import { checkSchemaSupport, validateAgainstSchema, validateToolCalls } from "../src/core/3-router/schema-validator";
import { idleGpu } from "./idle-gpu";

test("sticky: disjoint key sources, true LRU and absolute expiry", () => {
  const base = {system:"",tools:[],firstUserMessage:"a"};
  expect(deriveStickyKey({...base,sessionId:"a"}).key).not.toBe(deriveStickyKey({...base,promptCacheKey:"a"}).key);
  let now = 0;
  const cache = new StickyRouter({maxEntries:2,ttlMs:10,nowMs:()=>now});
  const cls = {billing:"free", privacy:"none", family:"x", capabilities:[], tierFloor:null};
  cache.set("p","a","1",cls); cache.set("p","b","2",cls);
  now = 5; cache.get("p","a"); cache.set("p","c","3",cls);
  expect(cache.get("p","b")).toBeUndefined();
  expect(cache.get("p","a")?.targetId).toBe("1");
  now = 10; expect(cache.get("p","a")).toBeUndefined();
});

test("EWMA: downgrade before breaker, no observation bias, idle recovery", () => {
  let now = 0;
  const scores = new EwmaScorer({nowMs:()=>now,decayMs:1000});
  const sample = {target:"a",version:"1",success:false};
  scores.record(sample); scores.record(sample);
  expect(scores.score("a","1").degraded).toBe(true);
  scores.record({...sample,censored:true});
  now = 100;
  const score = scores.score("a","1");
  expect(score.samples).toBe(2); expect(scores.score("a","1")).toEqual(score);
  now = 10000; expect(scores.score("a","1").degraded).toBe(false);
});

test("GPU: byte accounting, pending reservations, release, invalid estimates", () => {
  const guard = idleGpu(); const snap = guard.getSnapshot();
  guard.getSnapshot = () => ({...snap,vramFreeMb:10,vramTotalMb:12});
  const bytes = guard.estimateRequestBytes({weightsMb:1,loraNonResidentMb:1,kvBytesPerToken:4,kvIncrementalTokens:20,kvQuantFactor:0.5,workspaceBytes:10});
  expect(bytes).toBe(2097202);
  expect(guard.reserve("a",bytes).ok).toBe(true);
  expect(guard.reserve("b",7*1048576).ok).toBe(false);
  guard.release("a"); expect(guard.reserve("b",7*1048576).ok).toBe(true);
  guard.release("b"); expect(guard.reserve("c",NaN).ok).toBe(false);
  expect(guard.outstandingReservationBytes()).toBe(0);
});

test("schema: named properties, own keys, integer, unsupported nested keywords and tool arguments", () => {
  const schema = {type:"object",properties:{n:{type:"integer"}},required:["n"],additionalProperties:false};
  expect(checkSchemaSupport(schema).supported).toBe(true);
  expect(checkSchemaSupport({properties:{n:{$ref:"remote"}}}).supported).toBe(false);
  expect(validateAgainstSchema({n:1},schema).ok).toBe(true);
  expect(validateAgainstSchema({n:1,constructor:1},schema).ok).toBe(false);
  expect(validateAgainstSchema({},{required:["constructor"]}).ok).toBe(false);
  const declared = [{name:"f",parameters:schema}];
  const call = (args:string) => validateToolCalls([{function:{name:"f",arguments:args}}],declared).ok;
  expect(call('{"n":1}')).toBe(true); expect(call('{"n":1.1}')).toBe(false); expect(call('[]')).toBe(false);
});
