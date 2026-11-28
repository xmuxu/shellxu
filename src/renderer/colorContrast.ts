export function contrastRatio(first: string, second: string) {
  const luminance = (hex: string) => {
    const channels = [1, 3, 5].map((start) => {
      const value = parseInt(hex.slice(start, start + 2), 16) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  };
  const a = luminance(first),
    b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

export function readableGrayInk(color: string) {
  if (!/^#[\da-f]{6}$/i.test(color)) return '#080808';
  const original = [1, 3, 5].map((start) => parseInt(color.slice(start, start + 2), 16));
  // Remove the washed-out component before darkening so warning/error hues
  // remain distinguishable, instead of turning every keyword almost black.
  const neutral = Math.min(...original) * 0.85;
  const channels = original.map((channel) => channel - neutral);
  for (let step = 0; step <= 100; step++) {
    const ink =
      '#' +
      channels
        .map((channel) =>
          Math.round(channel * (1 - step / 100))
            .toString(16)
            .padStart(2, '0'),
        )
        .join('');
    if (contrastRatio(ink, '#808080') >= 3.1) return ink;
  }
  return '#080808';
}
