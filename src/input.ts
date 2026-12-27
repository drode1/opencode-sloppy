// OMP removes a provider-added closer before parsing Sloppy. Keep escaped
// rows and markers inside the body; only blank lines or fences may follow.
export function stripPatchTrailer(input: string) {
  for (let end = input.length; end > 0;) {
    const start = input.lastIndexOf("\n", end - 1) + 1;
    const row = input.slice(start, end);
    if (/^\*{3}[ \t]+end[ \t]+patch\s*$/i.test(row)) return input.slice(0, start);
    if (row.trim() && !/^[ \t]*(?:```|~~~)/.test(row)) break;
    end = start - 1;
  }
  return input;
}

// Match the native parser's decoded anchor for coordinate and conflict
// checks. Never turn quoted file text into directives before splitting.
export function decodeAnchor(text: string) {
  return text.replace(/^\\(?=\\*(?:@@:(?:[a-z]|\s*$)|\*{3}[ \t]+end[ \t]+patch[ \t]*$))/gim, "")
    .replace(/@@\u200b(?=\u200b*:(?:open|find|repn?|before|after)\b)/g, "@@");
}

// Advertise one required string so Code Mode offers tools.edit(input).
// Validate older object calls too, without mixing the two protocols.
export function editInput(legacy: boolean, codeMode = false) {
  const allowObject = legacy && !codeMode;
  const json = () => ({
    type: "object",
    properties: {
      input: { type: "string", description: "Edit text" },
      ...(allowObject ? {
        path: { type: "string" }, oldString: { type: "string" }, newString: { type: "string" },
        replaceAll: { type: "boolean" },
      } : {}),
    },
    required: allowObject ? [] : ["input"],
    additionalProperties: false,
  });
  return {
    "~standard": {
      version: 1 as const,
      vendor: "opencode-sloppy",
      jsonSchema: { input: json, output: json },
      validate(value: unknown) {
        if (value && typeof value === "object" && !Array.isArray(value)) {
          const fields = Object.keys(value);
          const data = value as Record<string, unknown>;
          if (fields.length === 1 && typeof data.input === "string" &&
              (data.input.trim()==="@@:help" || /^(?:@@:preview\r?\n)?@@:open /.test(data.input.trimStart())))
            return { value };
          if (legacy && fields.every(k => ["path", "oldString", "newString", "replaceAll"].includes(k)) &&
              typeof data.path === "string" && data.path.length &&
              typeof data.oldString === "string" && typeof data.newString === "string" &&
              (data.replaceAll === undefined || typeof data.replaceAll === "boolean"))
            return { value };
        }
        return { issues: [{ message: "Pass Sloppy text: @@:open path\\n@@:find\\nold\\n@@:rep\\nnew" }] };
      },
    },
  };
}
