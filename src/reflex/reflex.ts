// Case/diacritic-insensitive Turkish/English text folding shared by voice
// wake-word/command matching. Decision-making belongs to the model: there is
// no hardcoded command, site, app or shortcut catalog in the agent path.

function foldChar(ch: string): string {
  switch (ch) {
    case "İ":
    case "I":
    case "ı":
      return "i";
    case "Ç":
    case "ç":
      return "c";
    case "Ğ":
    case "ğ":
      return "g";
    case "Ö":
    case "ö":
      return "o";
    case "Ş":
    case "ş":
      return "s";
    case "Ü":
    case "ü":
      return "u";
    case "’":
    case "‘":
    case "`":
      return "'";
    default:
      return ch.toLowerCase();
  }
}

// Folding with a map back to the original string so payloads keep their
// original spelling, casing and diacritics.
export function foldWithMap(value: string): { folded: string; map: number[] } {
  let folded = "";
  const map: number[] = [];
  for (let index = 0; index < value.length; index++) {
    const ch = value[index]!;
    if (/\s/.test(ch)) {
      if (folded.length === 0 || folded.endsWith(" ")) continue;
      folded += " ";
      map.push(index);
      continue;
    }
    const out = foldChar(ch);
    for (let k = 0; k < out.length; k++) {
      folded += out[k];
      map.push(index);
    }
  }
  if (folded.endsWith(" ")) {
    folded = folded.slice(0, -1);
    map.pop();
  }
  return { folded, map };
}

export function foldText(value: string): string {
  return foldWithMap(value).folded;
}
