// object-fit: cover 的裁切：影像等比例放大填滿框，超出的部分平均裁掉兩邊。

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 寬 width、高 height 的影像以 cover 填進寬高比為 ratio 的框時，看得到的那一塊（影像座標）。 */
export function coverCrop(width: number, height: number, ratio: number): Rect {
  if (width / height > ratio) {
    const w = height * ratio;
    return { x: (width - w) / 2, y: 0, width: w, height };
  }
  const h = width / ratio;
  return { x: 0, y: (height - h) / 2, width, height: h };
}
