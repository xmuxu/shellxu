export type SerialAnsiResult = { text: string; remainder: string };

/** Remove serial display modes that can remain stuck after noisy device output. */
export function normalizeSerialAnsi(input: string, remainder = ''): SerialAnsiResult {
  if (!remainder && !/[\x0e\x0f\x1b]/.test(input)) return { text: input, remainder: '' };
  const source = remainder + input;
  let text = '';
  let index = 0;
  const special = /[\x0e\x0f\x1b]/g;

  while (index < source.length) {
    special.lastIndex = index;
    const match = special.exec(source);
    if (!match) {
      text += source.slice(index);
      break;
    }
    const escape = match.index;
    text += source.slice(index, escape);
    index = escape;
    if (source[index] === '\x0e' || source[index] === '\x0f') {
      // SO/SI shift between G0/G1. A stray byte can turn every later ASCII
      // letter into VT100 line art, even after the serial port reconnects.
      index++;
      continue;
    }
    if (index + 1 >= source.length) return { text, remainder: source.slice(index) };
    if (source[index + 1] === '(' || source[index + 1] === ')') {
      if (index + 2 >= source.length) return { text, remainder: source.slice(index) };
      const designation = source.slice(index, index + 3);
      // DEC special graphics designation persists until explicitly changed.
      // Serial logs should render literal ASCII; leave other designations alone.
      if (source[index + 2] !== '0') text += designation;
      index += 3;
      continue;
    }
    if (source[index + 1] !== '[') {
      text += source[index];
      index++;
      continue;
    }

    let end = index + 2;
    while (end < source.length) {
      const code = source.charCodeAt(end);
      if (code >= 0x40 && code <= 0x7e) break;
      end++;
    }
    if (end >= source.length) return { text, remainder: source.slice(index) };

    const parameters = source.slice(index + 2, end);
    const final = source[end];
    if (final === 'm') {
      const values = parameters.split(';');
      if (values.some((value) => Number(value) === 7)) {
        const safeValues = values.filter((value) => Number(value) !== 7);
        text += safeValues.length ? `\x1b[${safeValues.join(';')}m` : '\x1b[0m';
      } else text += source.slice(index, end + 1);
    } else if (!(parameters === '?5' && (final === 'h' || final === 'l'))) {
      text += source.slice(index, end + 1);
    }
    index = end + 1;
  }

  return { text, remainder: '' };
}
