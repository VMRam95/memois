// Turns the recording's audio (any rate, any channels) into 16 kHz mono PCM16, posted every 100 ms,
// for ElevenLabs Scribe live. Averaging decimation is enough for speech recognition.
class Pcm16 extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.acc = 0; this.n = 0; this.pos = 0;
    this.out = new Int16Array(1600); this.i = 0;
  }
  process([input]) {
    const chans = input?.length ?? 0;
    if (!chans) return true;
    for (let k = 0; k < input[0].length; k++) {
      let v = 0;
      for (let c = 0; c < chans; c++) v += input[c][k];
      this.acc += v / chans; this.n++; this.pos++;
      if (this.pos < this.ratio) continue;
      this.pos -= this.ratio;
      this.out[this.i++] = Math.max(-1, Math.min(1, this.acc / this.n)) * 0x7fff;
      this.acc = 0; this.n = 0;
      if (this.i === this.out.length) {
        this.port.postMessage(this.out.buffer, [this.out.buffer]);
        this.out = new Int16Array(1600); this.i = 0;
      }
    }
    return true;
  }
}
registerProcessor('pcm16', Pcm16);
