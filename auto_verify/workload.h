#pragma once
struct Random {
  std::mt19937_64 gen;
  int range(int low, int high) {
    return std::uniform_int_distribution<int>(low, high)(gen);
  }
};
template<class Pair> void trial(int id, U seed) {
  Random rng{std::mt19937_64(seed)};
  Pair pair;
  U now = 0, nextEvent = 0, nextLoad = 0, segment = 0;
  // Key-up times remain scheduled across preset boundaries.
  std::array<U, 128> off{};
  int voices = 0;
  try {
    while (running()) {
      if (now == nextLoad) {
        int index = rng.range(0, VIRUS_PRESET_COUNT - 1);
        if (index == pair.preset)
          index = (index + 1) % VIRUS_PRESET_COUNT;
        ++segment;
        ++stats[id].loads;
        if (!pair.load(index))
          break;
        nextLoad += interval;
      }
      for (int k = 0; k < 128; k++)
        if (off[k] == now && off[k]) {
          if (!pair.midi(0x80, k, rng.range(0, 127)))
            break;
          off[k] = 0;
          --voices;
        }
      if (!pair.failure.empty())
        break;
      if (now == nextEvent) {
        int op = rng.range(0, 99);
        if (voices < 32 && (op < 62 || !voices)) {
          int k = rng.range(24, 108);
          while (off[k])
            k = k == 108 ? 24 : k + 1;
          if (!pair.midi(0x90, k, rng.range(1, 127)))
            break;
          off[k] = now + rng.range(rate * 2 / 5, rate * 12);
          ++voices;
        } else if (op < 78) {
          if (!pair.midi(0xe0, rng.range(0, 127), rng.range(0, 127)))
            break;
        } else if (op < 90) {
          static constexpr int cc[] = {1,  2,  4,  7,  10, 11,
                                       71, 72, 73, 74, 91, 93};
          if (!pair.midi(0xb0, cc[rng.range(0, 11)], rng.range(0, 127)))
            break;
        } else {
          int key = rng.range(0, 127);
          while (!off[key])
            key = (key + 1) % 128;
          if (!pair.midi(0xa0, key, rng.range(0, 127)))
            break;
        }
        nextEvent = now + rng.range(44, 8820);
      }
      U end = std::min({now + block, nextLoad, nextEvent});
      for (auto t : off)
        if (t)
          end = std::min(end, t);
      if (!pair.render(int(end - now)))
        break;
      stats[id].frames += end - now;
      now = end;
      if (now == nextLoad)
        ++stats[id].done;
    }
  } catch (const std::exception &e) {
    pair.failure = std::string("DSP_ERROR exception: ") + e.what();
  }
  pair.finish();
  if (!pair.failure.empty())
    pair.report(id, seed, segment, now);
}
template<class Pair> void worker(int id) {
  try {
    while (running()) {
      U seed = baseSeed + 0x9e3779b97f4a7c15ULL * sequence.fetch_add(1);
      trial<Pair>(id, seed);
    }
  } catch (const std::exception &e) {
    fatal = true;
    message(std::string("worker/report failure: ") + e.what());
  }
}

