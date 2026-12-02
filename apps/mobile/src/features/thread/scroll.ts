/** In an inverted list offset zero is the newest message. Allow small touch drift. */
export function followsNewest(offset: number): boolean {
  return offset <= 48;
}
