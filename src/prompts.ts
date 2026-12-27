import type { Profile } from "./adaptive.js";

const compact = `Sloppy for existing files. Rename every whole identifier:
@@:open file.ts
@@:find
oldName
@@:repn
newName
For one unique block use @@:rep instead of @@:repn. Use @@:before/@@:after to insert. Repeat @@:find or @@:open in one repository per call. Match disjoint parts of the original text.`;
const standard = compact + ` Include unique context in @@:find. No +/- prefixes. Escape literal header lines with a leading backslash. Example:
@@:find
first line
old
@@:rep
first line
new`;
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
      if (at<0 || (part[at+4+original.length] && part[at+4+original.length]!=="\n") || at>1024 || part.slice(0,at).includes("\n- tools.")) return part;
      const prefix = part.slice(0,at+4);
      const signature = profile==="native" && id==="edit"
        ? prefix.replace(/^(?:\/\*\* Edit text \*\/ )?input: string\)/,"input: {path:string,oldString:string,newString:string,replaceAll?:boolean})")
        : prefix;
      return signature+replacement+part.slice(at+4+original.length);
    }).join("\n- tools."+id+"(");
  }
  return text;
}
