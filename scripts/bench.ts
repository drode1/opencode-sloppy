import { plan } from "../src/engine.js";
import { editArgs } from "../src/state.js";

for (const n of [100, 50_000]) {
  const text = Array.from({length:n},(_,i)=>`line ${i} abcdefghijklmnop`).join("\n") + "\n";
  const target = "line 50 abcdefghijklmnop";
  for (const action of ["rep","repn"]) {
    const times = [];
    let bytes = 0;
    for (let i=0;i<8;i++) {
      const start = performance.now();
      const [change] = await plan(`@@:open file.txt\n@@:find\n${target}\n@@:${action}\nupdated`,async()=>text);
      const args = editArgs(change);
      const ms = performance.now()-start;
      if (i) times.push(ms);
      if (text.replace(args.oldString,()=>args.newString) !== text.replace(target,"updated"))
        throw Error("Unexpected edit result");
      bytes = Buffer.byteLength(args.oldString)+Buffer.byteLength(args.newString);
    }
    console.log({lines:n,action,medianMs:times.sort((a,b)=>a-b)[3],bytes});
  }
}
