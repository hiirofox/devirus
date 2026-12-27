#include "pcm.h"
#include "ref.h"
#include "virus_presets.h"
#include <algorithm>
#include <array>
#include <atomic>
#include <charconv>
#include <chrono>
#include <csignal>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <iomanip>
#include <iostream>
#include <memory>
#include <mutex>
#include <random>
#include <sstream>
#include <stdexcept>
#include <thread>
#include <vector>

namespace fs = std::filesystem;
using Clock = std::chrono::steady_clock;
using U = uint64_t;
constexpr int rate = 44100, block = 441, interval = 2 * rate;
constexpr U basis = 14695981039346656037ULL;
constexpr int maxWorkers = 64;
struct Stats {
  std::atomic<U> loads{}, failures{}, done{}, frames{};
};
Stats stats[maxWorkers];
std::atomic<bool> fatal{};
std::atomic<U> sequence{};
std::mutex console;
static_assert(std::atomic<bool>::is_always_lock_free);
std::atomic<bool> interrupted{};
Clock::time_point deadline = Clock::time_point::max();
fs::path reports = "reports";
U baseSeed;
int workers = 16;
bool running() {
  return !fatal.load() && !interrupted && Clock::now() < deadline;
}
void message(const std::string &text) {
  std::lock_guard<std::mutex> lock(console);
  std::cout << "\r" << std::left << std::setw(100) << text << "\n"
            << std::flush;
}
U number(std::string_view s) {
  U n = 0;
  auto r = std::from_chars(s.data(), s.data() + s.size(), n);
  if (r.ec != std::errc{} || r.ptr != s.data() + s.size())
    throw std::runtime_error("invalid number");
  return n;
}
uint32_t bits(float f) {
  uint32_t n;
  std::memcpy(&n, &f, 4);
  return n;
}
void hashSample(U &h, uint32_t n) {
  for (int i = 0; i < 4; i++) {
    h ^= n & 255;
    h *= 1099511628211ULL;
    n >>= 8;
  }
}
struct Pair {
  using Aot = std::unique_ptr<VirusInstance, decltype(&VirusClose)>;
  using Jit = std::unique_ptr<Ref, decltype(&closeRef)>;
  Aot a{nullptr, VirusClose};
  Jit j{nullptr, closeRef};
  PcmAlignment pcm;
  U ha = basis, hj = basis, frames = 0, nonzero = 0;
  int preset = -1, rcA = 0, rcJ = 0;
  std::string failure;
  std::ostringstream events, detail;
  bool status(const char *where) {
    if (!rcA && !rcJ)
      return true;
    failure = std::string("DSP_ERROR ") + where +
              " AOT=" + std::to_string(rcA) + " JIT=" + std::to_string(rcJ);
    return false;
  }
  bool load(int index) {
    if (index < 0 || index >= VIRUS_PRESET_COUNT)
      throw std::runtime_error("invalid preset");
    preset = index;
    // Replay needs the entire input history when a single preserves state.
    if (!a)
      events << "SNOW_DEBUG_V1 44100 441\n";
    const auto &p = virus_presets[index];
    if (!a) {
      VirusConfig cfg = {VIRUS_ABI_VERSION, rate, block, 0, nullptr};
      a.reset(VirusInit(&cfg));
    }
    rcA = a ? VirusLoadParams(a.get(), p.data, p.size) : VIRUS_ERR_MEMORY;
    events << "P " << index << " " << rcA << "\n";
    bool restored = false;
    if (j)
      rcJ = loadRef(j.get(), p.data, restored);
    if (!j || (restored && !rcJ)) {
      j.reset();
      j.reset(createRef(p.data));
      rcJ = j ? 0 : VIRUS_ERR_STATE;
    }
    return status("preset");
  }
  bool midi(int s, int d1, int d2) {
    if (!a || !j || s < 128 || s > 239 || d1 < 0 || d1 > 127 || d2 < 0 ||
        d2 > 127)
      throw std::runtime_error("invalid MIDI");
    uint8_t bytes[] = {uint8_t(s), uint8_t(d1), uint8_t(d2)};
    rcA = VirusProcessMidi(a.get(), bytes, 3);
    rcJ = midiRef(j.get(), bytes, 3);
    events << "M " << s << " " << d1 << " " << d2 << " " << rcA << "\n";
    return status("MIDI");
  }
  void compare(const PcmAlignment::Frame &x, const PcmAlignment::Frame &y,
               U i) {
    for (int c = 0; c < 2; ++c) {
      hashSample(ha, x[c]);
      hashSample(hj, y[c]);
      nonzero += (x[c] & 0x7fffffff) != 0;
    }
    if (x == y)
      return;
    if (failure.empty()) {
      failure =
          "DIVERGED frame=" + std::to_string(i) + (x[0] != y[0] ? " L" : " R");
      detail << "native_frame jit_frame native_L native_R jit_L jit_R (float32 "
                "bits)\n";
    }
    if (differences++ < 8)
      detail << std::dec << i + std::max(0, -pcm.shift) << " "
             << i + std::max(0, pcm.shift) << std::hex << " " << x[0] << " "
             << x[1] << " " << y[0] << " " << y[1] << "\n";
  }
  U differences = 0;
  void finish() {
    if (failure.empty())
      pcm.finish([this](auto x, auto y, U i) { compare(x, y, i); });
  }
  bool render(int n) {
    if (!a || !j || n < 1 || n > block)
      throw std::runtime_error("invalid block");
    float x[2][block], y[2][block];
    rcA = VirusProcessBlock(a.get(), x[0], x[1], n);
    events << "B " << n << " " << rcA << "\n";
    rcJ = blockRef(j.get(), y[0], y[1], n);
    if (!status("render"))
      return false;
    for (int i = 0; i < n; ++i)
      pcm.push({bits(x[0][i]), bits(x[1][i])}, {bits(y[0][i]), bits(y[1][i])},
               [this](auto l, auto r, U t) { compare(l, r, t); });
    frames += n;
    return failure.empty();
  }
  std::string summary() const {
    std::ostringstream out;
    out << "preset=" << preset << " "
        << (failure.empty() ? (pcm.shift ? "SHIFT_EXACT" : "EXACT") : failure)
        << " shift=" << pcm.shift << " compared=" << pcm.compared
        << " frames=" << frames << " active_samples=" << nonzero
        << " hash=" << std::hex << ha << "/" << hj;
    return out.str();
  }
  void dump(std::ostream &o) {
    o << summary() << "\n" << detail.str();
    dumpState(o, a.get(), j.get());
  }
  void report(int id, U seed, U iteration, U timeline) {
    auto name = std::to_string(seed) + "-w" + std::to_string(id);
    auto path = reports / name;
    auto write = [&](const char *suffix, auto fn) {
      std::ofstream f;
      f.exceptions(std::ios::failbit | std::ios::badbit);
      f.open(path.string() + suffix, std::ios::binary);
      fn(f);
      f.close();
    };
    write(".events.txt", [&](auto &f) {
      f << events.str() << "END " << (rcA ? 1 : 0) << "\n";
    });
    write(".session.log", [&](auto &f) {
      f << "seed=" << seed << " worker=" << id << " segment=" << iteration
        << " timeline_frame=" << timeline
        << " sample_rate=44100 hash=FNV1a64-f32le-LR\n";
      if (preset >= 0)
        f << "name=" << virus_presets[preset].name << "\n";
      dump(f);
    });
    ++stats[id].failures;
    message("w" + std::to_string(id) + " P" + std::to_string(preset) + " " +
            failure + " " + name);
  }
};
struct Random {
  std::mt19937_64 gen;
  int range(int low, int high) {
    return std::uniform_int_distribution<int>(low, high)(gen);
  }
};
void trial(int id, U seed) {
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
void worker(int id) {
  try {
    while (running()) {
      U seed = baseSeed + 0x9e3779b97f4a7c15ULL * sequence.fetch_add(1);
      trial(id, seed);
    }
  } catch (const std::exception &e) {
    fatal = true;
    message(std::string("worker/report failure: ") + e.what());
  }
}

int replay(const fs::path &path) {
  std::ifstream f(path);
  std::string header;
  if (!std::getline(f, header) || header != "SNOW_DEBUG_V1 44100 441")
    throw std::runtime_error("invalid replay header");
  Pair pair;
  std::string kind;
  int x, y, z, rc;
  while (f >> kind) {
    if (kind == "END" && f >> x) {
      if (pair.preset < 0 || x < 0 || x > 1 || (f >> kind))
        break;
      pair.finish();
      if (!pair.failure.empty()) {
        pair.dump(std::cout);
        return 1;
      }
      std::cout << pair.summary() << "\n";
      return 0;
    }
    if (kind == "P" && f >> x >> rc)
      pair.load(x);
    else if (kind == "M" && f >> x >> y >> z >> rc)
      pair.midi(x, y, z);
    else if (kind == "B" && f >> x >> rc)
      pair.render(x);
    else
      break;
    if (!pair.failure.empty()) {
      pair.dump(std::cout);
      return 1;
    }
  }
  throw std::runtime_error("invalid or incomplete replay");
}
int check(int argc, char **argv) {
  int pass = 0, active = 0;
  for (int i = 2; i < argc; i++) {
    auto index = number(argv[i]);
    if (index >= VIRUS_PRESET_COUNT)
      throw std::runtime_error("invalid preset");
    Pair p;
    if (p.load(int(index))) {
      for (int b = 0; b < 40; b++) {
        if (b == 5 && !p.midi(144, 60, 100))
          break;
        if (!p.render(block))
          break;
      }
    }
    p.finish();
    if (p.failure.empty()) {
      ++pass;
      active += p.nonzero != 0;
    }
    std::cout << p.summary() << "\n";
  }
  std::cout << "passed=" << pass << "/" << argc - 2
            << " audible_passes=" << active << "\n";
  return pass == argc - 2 ? 0 : 1;
}
void progress(bool final) {
  U loads = 0, done = 0, errors = 0, frames = 0;
  for (int i = 0; i < workers; ++i) {
    loads += stats[i].loads;
    done += stats[i].done;
    errors += stats[i].failures;
    frames += stats[i].frames;
  }
  std::lock_guard<std::mutex> lock(console);
  std::ostringstream line;
  line << "workers=" << workers << " presets=" << loads << " full2s=" << done
       << " errors=" << errors << " audio_s=" << frames / rate;
  std::cout << "\r" << std::left << std::setw(78) << line.str();
  if (final)
    std::cout << "\n";
  std::cout.flush();
}
#if SNOW_PC_HIT_TEST
extern "C" void snow_pc_hit_start(void);
#endif
int main(int argc, char **argv) try {
#if SNOW_PC_HIT_TEST
  snow_pc_hit_start();
#endif
  if (argc >= 3 && std::string_view(argv[1]) == "--check")
    return check(argc, argv);
  if (argc == 3 && std::string_view(argv[1]) == "--replay")
    return replay(argv[2]);
  auto start = Clock::now();
  U seconds = 0;
  baseSeed = std::chrono::system_clock::now().time_since_epoch().count();
  for (int i = 1; i < argc; i++) {
    std::string opt = argv[i];
    if (opt == "--help") {
      std::cout << "auto_verify [--seconds N] [--threads 1..64] [--seed N] "
                   "[--reports DIR]\n"
                   "auto_verify --replay FILE.events.txt\n"
                   "auto_verify --check PRESET [PRESET ...]\n";
      return 0;
    }
    if (++i >= argc)
      throw std::runtime_error("missing option value");
    if (opt == "--seconds")
      seconds = number(argv[i]);
    else if (opt == "--threads") {
      auto n = number(argv[i]);
      if (n < 1 || n > maxWorkers)
        throw std::runtime_error("invalid thread count");
      workers = int(n);
    } else if (opt == "--seed")
      baseSeed = number(argv[i]);
    else if (opt == "--reports")
      reports = argv[i];
    else
      throw std::runtime_error("unknown option " + opt);
  }
  if (seconds > 315360000)
    throw std::runtime_error("duration out of range");
  if (seconds)
    deadline = start + std::chrono::seconds(seconds);
  std::signal(SIGINT, [](int) { interrupted = 1; });
  fs::create_directories(reports);
  auto root = reports;
  U stamp = std::chrono::system_clock::now().time_since_epoch().count();
  do {
    reports = root / std::to_string(stamp++);
  } while (!fs::create_directory(reports));
  std::cout << "seed=" << baseSeed
            << " reports=" << fs::absolute(reports).string() << "\n";
  std::vector<std::thread> pool;
  try {
    for (int i = 0; i < workers; i++)
      pool.emplace_back(worker, i);
  } catch (...) {
    fatal = true;
    for (auto &t : pool)
      t.join();
    throw;
  }
  while (running()) {
    progress(false);
    std::this_thread::sleep_for(std::chrono::milliseconds(250));
  }
  for (auto &t : pool)
    t.join();
  progress(true);
  return fatal ? 2 : 0;
} catch (const std::exception &e) {
  std::cerr << e.what() << "\n";
  return 2;
}
