// Bundle just the four supported linear symbologies, with the original ZXing row
// thresholding and scan line selection. No 2D detector, camera UI or writer.
import {adaptive128} from './adaptive128';
import GlobalHistogramBinarizer from '@zxing/library/es2015/core/common/GlobalHistogramBinarizer';
import DecodeHintType from '@zxing/library/es2015/core/DecodeHintType';
import OneDReader from '@zxing/library/es2015/core/oned/OneDReader';
import Code128Reader from '@zxing/library/es2015/core/oned/Code128Reader';
import Code39Reader from '@zxing/library/es2015/core/oned/Code39Reader';
import Code93Reader from '@zxing/library/es2015/core/oned/Code93Reader';
import ITFReader from '@zxing/library/es2015/core/oned/ITFReader';

class ParcelReader extends OneDReader {
  constructor() {
    super();
    this.readers=[new Code128Reader(),new Code39Reader(),new Code93Reader(),new ITFReader()];
  }
  decodeRow(row, bits, hints) {
    for (const reader of this.readers) {
      try { return reader.decodeRow(row, bits, hints); } catch {}
    }
    throw new Error('No matching format');
  }
}

// A frame can be read by rows or columns without a grayscale copy or rotation.
class ScanLines {
  constructor(rgba,w,h,vertical) {
    this.pixels=rgba;
    this.w=w; this.h=h; this.vertical=vertical;
    this.binarizer=new GlobalHistogramBinarizer(this);
  }
  getWidth(){return this.vertical ? this.h : this.w}
  getHeight(){return this.vertical ? this.w : this.h}
  isRotateSupported(){return false}
  getBlackRow(y,row){return this.binarizer.getBlackRow(y,row)}
  getRow(y,line) {
    const n=this.getWidth(), pixels=this.pixels;
    let i=4*(this.vertical ? y : y*this.w);
    const step=this.vertical ? 4*this.w : 4;
    for(let x=0;x<n;x++,i+=step)line[x]=(pixels[i]+2*pixels[i+1]+pixels[i+2])>>2;
    return line;
  }
}
const reader=new ParcelReader();
const quick=new Map();
const thorough=new Map([[DecodeHintType.TRY_HARDER,true]]);
export function scan(bytes,width,height,live) {
  if(width<1||height<1||bytes.length!==4*width*height)return '';
  const code128=adaptive128(bytes,width,height,live);
  if(code128)return code128;
  for(const vertical of live?[false]:[false,true]){
    const lines=new ScanLines(bytes,width,height,vertical);
    try {
      const code=reader.decode(lines,live?quick:thorough).getText().trim();
      if(/^[a-zA-Z0-9 -]{7,48}$/.test(code))return code;
    } catch {}
  }
  return '';
}
