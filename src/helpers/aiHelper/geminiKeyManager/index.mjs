export default class GeminiKeyManager {
    constructor(envVar) {
        const raw = envVar || process.env.APP_AI_GEMINI_API_KEYS || '';
        this.keys = raw.split(',').map(k => k.trim()).filter(Boolean);
        this.idx = 0;
    }

    getCurrentKey() {
        return this.keys[this.idx];
    }

    getKeysInOrder() {
        return [...this.keys.slice(this.idx), ...this.keys.slice(0, this.idx)];
    }

    moveNextIfCurrent(key) {
        if (this.getCurrentKey() === key) this.moveNext();
    }
    
    moveNext() {
        if (this.keys.length === 0) return;
        this.idx = (this.idx + 1) % this.keys.length;
    }

    // Number of available keys. Caller can use this to stop after
    // trying all keys once.
    getKeyCount() {
        return this.keys.length;
    }
}
