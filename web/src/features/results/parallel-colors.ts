/*!
 * Adapted from HoloViz Colorcet 3.2.1, glasbey_dark and glasbey_light.
 * Source and warranty disclaimer: https://github.com/holoviz/colorcet/tree/v3.2.1
 * Licensed under CC BY 4.0: https://creativecommons.org/licenses/by/4.0/
 *
 * Filtered for at least 1.6:1 contrast on each chart background at 50% opacity.
 * Each of the 96 colors maximizes the minimum OKLab distance to the colors
 * already chosen, measured after compositing.
 */
export const parallelPalette = {
  light: `
    #d60000 #00acc6 #0000dd #e252ff #004b00 #fb7c00 #16a300 #5949a3
    #380000 #a101c3 #ac8399 #9e4b00 #f2007b #87004f #4985ff #528549
    #f64470 #4d33ff #086b83 #60383b #909101 #5901a3 #9738db #c67ee8
    #a33b74 #eb4d00 #ff00cd #0054c1 #b58346 #6e70aa #2db152 #790000
    #a32818 #ff7752 #382d00 #6e00eb #4b4f01 #5d95aa #c85748 #ca0044
    #006d2d #1859ff #ba00fd #8a6d4f #af5dd1 #009744 #fd1500 #7e2a8e
    #e47ba7 #596d00 #526077 #1626ff #0774d8 #878ed1 #93a14f #0087b1
    #018700 #1ca1ff #546744 #6466ef #008069 #60006e #59aa75 #ff5238
    #8956af #eb5ed4 #50807c #cc7407 #015438 #c4668e #805059 #8287ff
    #2b8ad4 #db03b3 #c63189 #a7423b #34574d #2f5282 #9e0174 #a55b6b
    #4801cc #d48580 #af6dff #e16e31 #ef52a3 #c136d6 #ba5e21 #5e1123
    #aa002d #7b4b85 #b15093 #755900 #364424 #eb0552 #876bd8 #d14867
  `
    .trim()
    .split(/\s+/),
  dark: `
    #018700 #ff28fd #ebffd4 #ff6200 #07ef00 #59b5df #855b89 #ffaaf6
    #bfbc4d #da015d #f9ff00 #9a6900 #00fdcf #00ba69 #c672dd #b800d4
    #cc9790 #008579 #ff548e #9ee2ff #ffc38e #9cfb75 #afa5ff #77975b
    #ffcd03 #56dd77 #bf6d82 #ffd4ef #d84621 #97bca8 #b89500 #c144bc
    #ffa52f #89ba00 #05b3aa #a55949 #ff59da #eb01c3 #00b800 #647748
    #9387a7 #cdbfe4 #d4e29e #b63862 #95fde2 #e48eff #00753f #00ff75
    #ff9070 #97ff00 #5d8c90 #f90087 #00dfc3 #366962 #d88052 #d442fd
    #a08052 #acaac8 #c68ecd #ff8ec8 #fdf490 #89dbb3 #d3008c #599000
    #e25660 #009e7c #9946ae #ff3628 #00cff9 #31d400 #cae256 #7ea59a
    #f77589 #6d7400 #b1e400 #dfacb6 #7ecdf2 #d6e8ff #e6a872 #db7e01
    #85d401 #ac567c #ff3464 #b500ff #3b6d01 #60b385 #8abf5d #d69a36
    #baaa80 #d154a5 #00a316 #fde1b1 #f9eb4d #ffbad6 #df4dcd #aa5dca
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
