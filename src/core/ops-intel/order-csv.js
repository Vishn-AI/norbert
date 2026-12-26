/**
 * Platform-neutral CSV ingestion for order exception review.
 * Accepts exports from commerce tools, ERPs, WMSs, carrier reports or spreadsheets
 * when their columns can be mapped to the documented order fields.
 */
export const MAX_ORDER_CSV_BYTES = 512 * 1024;
const MAX_ROWS = 5000;
const ALIASES = {
  order_id: ["order_id","order_number","order_no","order","reference","reference_number","sales_order","sales_order_id","external_order_id"],
  status: ["status","order_status","payment_status"],
  fulfillment_status: ["fulfillment_status","fulfilment_status","shipping_status","delivery_status","fulfillment","fulfilment"],
  created_at: ["created_at","order_date","created","purchase_date","placed_at","date_created"],
  promised_ship_at: ["promised_ship_at","promised_ship_date","ship_by","ship_by_date","dispatch_due","dispatch_due_date","expected_ship_date","fulfillment_due_date","fulfilment_due_date"],
  shipped_at: ["shipped_at","ship_date","shipped_date","dispatch_date","dispatched_at","fulfilled_at"],
  last_tracking_event_at: ["last_tracking_event_at","tracking_updated_at","last_tracking_update","last_event_at","tracking_event_date","last_scan_at"],
  expected_delivery_at: ["expected_delivery_at","estimated_delivery_date","delivery_estimate","expected_delivery_date","eta","estimated_delivery"],
  delivered_at: ["delivered_at","delivery_date","delivered_date","actual_delivery_date"],
  source_reference: ["source_reference","source_ref","row_reference","record_reference","source_id"]
};
function parseRows(csv) {
  if (typeof csv !== "string" || !csv.trim()) throw new TypeError("CSV content is required.");
  if (new TextEncoder().encode(csv).byteLength > MAX_ORDER_CSV_BYTES) throw new RangeError(`CSV exceeds ${MAX_ORDER_CSV_BYTES} bytes.`);
  const rows=[]; let row=[],cell="",quoted=false;
  for(let i=0;i<csv.length;i++){
    const ch=csv[i];
    if(quoted){if(ch==='"'&&csv[i+1]==='"'){cell+='"';i++;}else if(ch==='"')quoted=false;else cell+=ch;}
    else if(ch==='"'&&cell.length===0)quoted=true;
    else if(ch===","){row.push(cell);cell="";}
    else if(ch==="\n"||ch==="\r"){if(ch==="\r"&&csv[i+1]==="\n")i++;row.push(cell);cell="";if(row.some(v=>v.trim()!==""))rows.push(row);row=[];}
    else cell+=ch;
  }
  if(quoted)throw new TypeError("CSV contains an unterminated quoted field.");
  row.push(cell);if(row.some(v=>v.trim()!==""))rows.push(row);
  if(rows.length<2)throw new TypeError("CSV must contain a header and at least one order row.");
  if(rows.length-1>MAX_ROWS)throw new RangeError(`CSV exceeds the ${MAX_ROWS} order limit.`);
  return rows;
}
const normalizeHeader=value=>String(value||"").replace(/^\uFEFF/,"").trim().toLowerCase().replace(/[^a-z0-9]+/g,"_").replace(/^_+|_+$/g,"");
export function parseOrderCsv(csv,{sourceLabel="uploaded-csv"}={}){
  const rows=parseRows(csv),headers=rows[0].map(normalizeHeader);
  if(headers.some(h=>!h))throw new TypeError("CSV contains an empty column heading.");
  if(new Set(headers).size!==headers.length)throw new TypeError("CSV contains duplicate column headings after normalisation.");
  const positions=new Map(headers.map((h,i)=>[h,i]));
  const fields=Object.entries(ALIASES).map(([field,aliases])=>[field,aliases.find(alias=>positions.has(alias))]).filter(([,header])=>header);
  if(!fields.some(([field])=>field==="order_id"))throw new TypeError("CSV needs an order identifier column, such as order_id, order_number or order_no.");
  const label=String(sourceLabel||"uploaded-csv").replace(/[\r\n]/g," ").slice(0,120);
  const orders=rows.slice(1).map((values,index)=>{
    if(values.length!==headers.length)throw new TypeError(`CSV row ${index+2} has ${values.length} columns; expected ${headers.length}.`);
    const order={};
    for(const [field,header] of fields){const value=values[positions.get(header)].trim();if(value!=="")order[field]=value;}
    if(!order.order_id)throw new TypeError(`CSV row ${index+2} has no order identifier.`);
    order.source_reference||=`${label}#row:${index+2}`;
    return order;
  });
  return {orders,ingestion:{format:"csv",rows_received:orders.length,columns_matched:fields.map(([field])=>field),source_label:label}};
}
