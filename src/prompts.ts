import type { Profile } from "./adaptive.js";

const compact = `Sloppy:
@@:open path
@@:find
old
@@:rep
new
Match unique context. Use @@:repn instead of @@:rep for all whole identifiers, @@:before/@@:after to insert. Batch with repeated @@:find or @@:open.`;
const standard = compact + ` No +/- prefixes. Rename once:
@@:open file.ts
@@:find
oldName
@@:repn
newName`;
const guided = standard + `\nFor duplicate matches use @@:find 42 after reading line 42. Prefix @@:preview for a dry run. @@:symbol Class::method then @@:rename newName uses local Mason references. Empty @@:rep deletes. A line containing … preserves an omitted block. More: @@:help.`;
export const instructions = (id:string,profile:Profile,code:boolean) => {
  if (profile==="native") return id==="patch" ? "Use *** Begin Patch, *** Update File: path, @@ hunks with +/- lines, *** End Patch."
    : "Pass {path,oldString,newString,replaceAll?} with exact text.";
  const body = profile==="compact"?compact:profile==="guided"?guided:standard;
  return (id==="edit" && !code ? "Pass input: " : "") + body +
    (id==="patch" ? " Only for create/delete/move use *** Begin Patch ... *** End Patch." : "");
};

export function catalog(text:string,profile:Profile) {
  if (profile==="compact") return text;
  for (const id of ["edit","patch"]) {
    const original = instructions(id,"compact",true).replaceAll("\n","\n  // ");
    const replacement = instructions(id,profile,true).replaceAll("\n","\n  // ");
    text = text.split("\n- tools."+id+"(").map((part,i)=>{
      if (!i) return part;
      const at=part.indexOf(" // "+original);
      if (at<0 || at>1024 || part.slice(0,at).includes("\n- tools.")) return part;
      const prefix = part.slice(0,at+4);
      const signature = profile==="native" && id==="edit"
        ? prefix.replace(/^(?:\/\*\* Edit text \*\/ )?input: string\)/,"input: {path:string,oldString:string,newString:string,replaceAll?:boolean})")
        : prefix;
      return signature+replacement+part.slice(at+4+original.length);
    }).join("\n- tools."+id+"(");
  }
  return text;
}
