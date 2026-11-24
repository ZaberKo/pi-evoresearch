/*!
 * Adapted from HoloViz Colorcet 3.2.1, glasbey_dark and glasbey_light.
 * Source and warranty disclaimer: https://github.com/holoviz/colorcet/tree/v3.2.1
 * Licensed under CC BY 4.0: https://creativecommons.org/licenses/by/4.0/
 *
 * Filtered for at least 1.6:1 contrast on each chart background at 50% opacity.
 * Each color maximizes the minimum OKLab distance to the colors already
 * chosen, measured after compositing. Colors close to the baseline rose
 * (--chart-baseline) are removed from both lists so only the baseline uses it:
 * OKLab distance below 0.12, or chroma above 0.1 within 20° of its hue.
 */
export const parallelPalette = {
  light: `
    #00acc6 #0000dd #e252ff #004b00 #fb7c00 #16a300 #5949a3 #380000
    #ac8399 #9e4b00 #4985ff #528549 #4d33ff #60383b #909101 #5901a3
    #9738db #c67ee8 #eb4d00 #0054c1 #b58346 #6e70aa #2db152 #790000
    #a32818 #ff7752 #382d00 #6e00eb #4b4f01 #5d95aa #006d2d #1859ff
    #ba00fd #af5dd1 #009744 #fd1500 #7e2a8e #596d00 #526077 #0774d8
    #878ed1 #93a14f #0087b1 #018700 #1ca1ff #546744 #008069 #60006e
    #ff5238 #eb5ed4 #50807c #cc7407 #015438 #805059 #8287ff #34574d
    #2f5282 #4801cc #e16e31 #c136d6 #ba5e21 #755900 #364424 #876bd8
  `
    .trim()
    .split(/\s+/),
  dark: `
    #ff28fd #ebffd4 #ff6200 #07ef00 #59b5df #855b89 #ffaaf6 #bfbc4d
    #f9ff00 #9a6900 #c672dd #b800d4 #008579 #9ee2ff #ffc38e #9cfb75
    #afa5ff #77975b #56dd77 #ffd4ef #d84621 #97bca8 #b89500 #c144bc
    #ffa52f #89ba00 #05b3aa #a55949 #ff59da #eb01c3 #9387a7 #cdbfe4
    #d4e29e #95fde2 #e48eff #00753f #00ff75 #97ff00 #5d8c90 #00dfc3
    #366962 #d88052 #d442fd #a08052 #acaac8 #c68ecd #fdf490 #89dbb3
    #599000 #009e7c #9946ae #ff3628 #00cff9 #cae256 #7ea59a #7ecdf2
    #d6e8ff #85d401 #b500ff #60b385 #8abf5d #fde1b1 #f9eb4d #df4dcd
  `
    .trim()
    .split(/\s+/),
};

/** Use each color once per cycle. Seed the shuffle so replay is repeatable. */
export function parallelColorIndices(count: number): number[] {
  const order = parallelPalette.light.map((_, index) => index);
  const indices: number[] = [];
  let seed = 0;
  for (let start = 0; start < count; start += order.length) {
    if (start > 0) {
      const previous = order.at(-1);
      for (let i = order.length - 1; i > 0; i--) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const j = Math.floor((seed / 2 ** 32) * (i + 1));
        [order[i], order[j]] = [order[j]!, order[i]!];
      }
      if (order[0] === previous) {
        [order[0], order[1]] = [order[1]!, order[0]!];
      }
    }
    indices.push(...order.slice(0, count - start));
  }
  return indices;
}
