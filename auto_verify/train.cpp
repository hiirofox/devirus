#include "virus_abi.h"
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

struct Trainer {
  std::unique_ptr<VirusInstance, decltype(&VirusClose)> a{nullptr, VirusClose};
  int preset = -1;
  std::string failure;
  float left[block], right[block];
  bool ok(int rc, const char *op) {
    if (rc) failure = std::string(op) + " rc=" + std::to_string(rc);
    return !rc;
  }
  bool load(int i) {
    preset = i;
    if (!a) {
      VirusConfig cfg{VIRUS_ABI_VERSION, rate, block, 0, nullptr};
      a.reset(VirusInit(&cfg));
      if (!a) throw std::runtime_error("VirusInit failed");
    }
    auto &p = virus_presets[i];
    return ok(VirusLoadParams(a.get(), p.data, p.size), "preset");
  }
  bool midi(uint8_t op, uint8_t x, uint8_t y) {
    uint8_t bytes[]{op,x,y};
    return ok(VirusProcessMidi(a.get(), bytes, 3), "midi");
  }
  bool render(int n) {
    return ok(VirusProcessBlock(a.get(), left, right, n), "render");
  }
  void finish() {}
  void report(int id, U seed, U, U frame) {
    ++stats[id].failures;
    std::ostringstream line;
    line << "worker=" << id << " seed=" << seed << " preset=" << preset
         << " frame=" << frame << " " << failure;
    message(line.str());
  }
};
#include "workload.h"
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
  auto start = Clock::now();
  U seconds = 0;
  baseSeed = std::chrono::system_clock::now().time_since_epoch().count();
  for (int i = 1; i < argc; i++) {
    std::string opt = argv[i];
    if (opt == "--help") {
      std::cout << "auto_train [--seconds N] [--threads 1..64] [--seed N]\n";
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
    else
      throw std::runtime_error("unknown option " + opt);
  }
  if (seconds > 315360000)
    throw std::runtime_error("duration out of range");
  if (seconds)
    deadline = start + std::chrono::seconds(seconds);
  std::signal(SIGINT, [](int) { interrupted = 1; });
  std::cout << "seed=" << baseSeed << "\n";
  std::vector<std::thread> pool;
  try {
    for (int i = 0; i < workers; i++)
      pool.emplace_back(worker<Trainer>, i);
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
