export class MemoryBank {
	constructor() {
		this.memory = {};
	}

	// dim: the dimension it is in (bot.game.dimension), kept as a fourth entry: the same numbers are
	// another spot in the nether (way_back.js).
	rememberPlace(name, x, y, z, dim = null) {
		this.memory[name] = dim ? [x, y, z, dim] : [x, y, z];
	}

	recallPlace(name) {
		return this.memory[name];
	}

	getJson() {
		return this.memory
	}

	loadJson(json) {
		this.memory = json;
	}

	getKeys() {
		return Object.keys(this.memory).join(', ')
	}
}