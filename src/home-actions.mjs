// Short-lived, one-item capabilities for an explicitly enabled Home action.
// The server-only integration credential itself remains exact-route GET-only.
import { createHmac, timingSafeEqual } from 'node:crypto';
const TTL=10*60*1000;
const validId=id=>typeof id==='string'&&/^[a-f0-9]{64}$/.test(id);
const signature=(key,origin,id,expires)=>createHmac('sha256',key).update(`home-notification-read-v1\n${origin}\n${id}\n${expires}`).digest('base64url');

export function validateHomeActionOrigin(origin,homeToken) {
 if(origin===undefined)return;
 let parsed;try{parsed=new URL(origin);}catch{throw Error('Home actions require a canonical HTTPS origin and a dedicated integration token.');}
 if(!homeToken||parsed.protocol!=='https:'||parsed.origin!==origin||parsed.username||parsed.password)throw Error('Home actions require a canonical HTTPS origin and a dedicated integration token.');
}

export function withHomeReadActions(preview,{key,origin,now}) {
 if(!origin)return preview;
 const expires=String(now+TTL);
 return {...preview,notifications:{...preview.notifications,items:preview.notifications.items.map(item=>
  item.unread&&validId(item.id)?{...item,readToken:`${expires}.${signature(key,origin,item.id,expires)}`} : item)}};
}

export function validHomeReadAction({id,readToken},{key,origin,now}) {
 if(!origin||!key||!validId(id)||typeof readToken!=='string'||readToken.length>80)return false;
 const match=/^(\d{13})\.([A-Za-z0-9_-]{43})$/.exec(readToken);
 if(!match)return false;
 const expires=Number(match[1]);
 if(expires<=now||expires>now+TTL)return false;
 return timingSafeEqual(Buffer.from(match[2]),Buffer.from(signature(key,origin,id,match[1])));
}
