export function modelRef(source: string) {
  const match = /^([a-z0-9-]{1,160}) ([1-9]\d{0,8})$/.exec(source.trim());
  return match ? { design: match[1]!, version: Number(match[2]) } : null;
}
