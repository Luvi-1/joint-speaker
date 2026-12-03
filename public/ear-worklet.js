// Runs on the audio thread of the device that listens during Auto-sync.
// Hands the microphone to the page in blocks, each stamped with the audio
// frame it belongs to, so the page knows exactly when every sample was heard.
class EarProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.size = 2048;
    this.buf = new Float32Array(this.size);
    this.n = 0;
    this.first = 0;
  }

  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    const frames = input ? input.length : 128;
    for (let i = 0; i < frames; i++) {
      if (this.n === 0) this.first = currentFrame + i;
      this.buf[this.n++] = input ? input[i] : 0;
      if (this.n === this.size) {
        this.port.postMessage({ frame: this.first, samples: this.buf }, [this.buf.buffer]);
        this.buf = new Float32Array(this.size);
        this.n = 0;
      }
    }
    return true;
  }
}

registerProcessor('ear-processor', EarProcessor);
