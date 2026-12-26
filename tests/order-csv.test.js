import test from "node:test";
import assert from "node:assert/strict";
import { parseOrderCsv } from "../src/core/ops-intel/order-csv.js";
test("maps common order export headings without a platform-specific connector",()=>{
 const result=parseOrderCsv(["Order Number,Order Status,Fulfilment Status,Order Date,Ship By,Tracking Updated,Estimated Delivery","A-100,paid,unfulfilled,2026-12-20,2026-12-22,,","A-101,paid,shipped,2026-12-20,2026-12-22,2026-12-24,2026-12-26"].join("\n"),{sourceLabel:"erp-export.csv"});
 assert.equal(result.orders.length,2);assert.equal(result.orders[0].order_id,"A-100");assert.equal(result.orders[0].fulfillment_status,"unfulfilled");assert.equal(result.orders[0].promised_ship_at,"2026-12-22");assert.equal(result.orders[0].source_reference,"erp-export.csv#row:2");assert.equal(result.ingestion.format,"csv");
});
test("supports quoted commas and escaped quotes",()=>{const result=parseOrderCsv('order_id,status,fulfillment_status,source_reference\nA-1,paid,unfulfilled,"ERP, ""North"""');assert.equal(result.orders[0].source_reference,'ERP, "North"');});
test("normalises headings and rejects missing identifiers",()=>{assert.equal(parseOrderCsv("Order ID,Delivery Status\nA-1,shipped").orders[0].order_id,"A-1");assert.throws(()=>parseOrderCsv("status,fulfillment_status\npaid,unfulfilled"),/order identifier column/);});
test("rejects malformed rows, duplicate headings and unterminated quotes",()=>{assert.throws(()=>parseOrderCsv("order_id,status\nA-1"),/has 1 columns; expected 2/);assert.throws(()=>parseOrderCsv("order_id,Order ID\nA-1,A-1"),/duplicate column headings/);assert.throws(()=>parseOrderCsv('order_id,status\nA-1,"paid'),/unterminated quoted field/);});
test("rejects empty files and oversized row counts",()=>{assert.throws(()=>parseOrderCsv(""),/CSV content is required/);const many="order_id\n"+Array.from({length:5001},(_,i)=>"A-"+i).join("\n");assert.throws(()=>parseOrderCsv(many),/5000 order limit/);});
