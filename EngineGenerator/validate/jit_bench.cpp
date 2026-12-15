#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <fstream>
#include <iterator>
#include <vector>

#include "dsp56kEmu/dsp.h"
#include "dsp56kEmu/esaiclock.h"
#include "dsp56kEmu/peripherals.h"

using namespace dsp56k;
using Clock = std::chrono::steady_clock;

static bool load(Memory &memory, const char *path, TWord &entry) {
    std::ifstream file(path, std::ios::binary);
    const std::vector<unsigned char> bytes{std::istreambuf_iterator<char>(file), {}};
    const auto word = [&bytes](size_t i) -> TWord {
        return (TWord(bytes[i]) << 16) | (TWord(bytes[i + 1]) << 8) | TWord(bytes[i + 2]);
    };
    for (size_t offset = 0; offset + 9 <= bytes.size();) {
        const auto command = word(offset);
        const auto address = word(offset + 3);
        const auto count = word(offset + 6);
        offset += 9;
        if (command == 4) {
            entry = address;
            return true;
        }
        if (command > 3 || count > (bytes.size() - offset) / 3) return false;
        for (TWord i = 0; i < count; ++i, offset += 3) {
            const auto value = word(offset);
            if (command == 3) {
                memory.set(MemArea_Y, address + i * 2, value & 0xfff000);
                memory.set(MemArea_Y, address + i * 2 + 1, (value & 0xfff) << 12);
            } else {
                memory.set(static_cast<EMemArea>(command), address + i, value);
            }
        }
    }
    return false;
}

int main(int argc, char **argv) {
    if (argc != 2) {
        std::fprintf(stderr, "Usage: snow_jit_bench snow_command_stream_be.bin\n");
        return 1;
    }
    static_assert(g_useJIT, "An AsmJit-enabled DSP56300 build is required");
    DefaultMemoryValidator validator;
    Memory memory(validator, 0x100000, 0x100000, 0x020000);
    Peripherals56367 periphY;
    Peripherals56362 periphX(&periphY);
    DSP dsp(memory, &periphX, &periphY);
    TWord entry = 0;
    if (!load(memory, argv[1], entry)) return 1;
    dsp.setPC(entry);
    periphX.getEsaiClock().setSamplerate(44100);
    auto &esai = periphX.getEsai();
    auto &hdi = periphX.getHDI08();
    uint64_t frames = 0;
    uint64_t nonzero = 0;
    auto silent = [](uint64_t &, Esai::RxFrame &frame) {
        frame.resize(2);
        frame[0] = {};
        frame[1] = {};
    };
    esai.setReadRxCallback(silent);
    periphY.getEsai().setReadRxCallback(silent);
    periphY.getEsai().setWriteTxCallback([](uint64_t &, const Esai::TxFrame &) {});
    esai.setWriteTxCallback([&](uint64_t &, const Esai::TxFrame &frame) {
        if (frame.size() < 2) return;
        ++frames;
        nonzero += (frame[0][0] & 0xffffff) != 0 || (frame[1][0] & 0xffffff) != 0;
    });
    auto render = [&](uint64_t n) {
        const auto stop = frames + n;
        for (uint64_t step = 0; step < 300000000 && frames < stop; ++step) {
            dsp.execJit();
            if ((step & 255) == 0) while (hdi.hasTX()) hdi.readTX();
        }
        return frames == stop;
    };
    if (!render(8820)) return 2;
    double seconds = 0;
    for (int voices = 1; voices <= 16; voices *= 2) {
        const auto first = frames;
        const auto audible = nonzero;
        const auto instructions = dsp.getInstructionCounter();
        const auto start = Clock::now();
        for (int on = 1; on >= 0; --on) {
            std::vector<TWord> midi;
            for (int note = 48; note < 48 + voices; ++note) {
                midi.insert(midi.end(), {on ? 0x90ffffu : 0x80ffffu,
                    (TWord(note) << 16) | 0xffffu, on ? 0x64ffffu : 0x00ffffu});
            }
            hdi.setHostFlags(0, 1);
            hdi.writeRX(midi);
            if (!render(((on ? 128u : 64u) - 1u) * 441u)) return 2;
        }
        const double elapsed = std::chrono::duration<double>(Clock::now() - start).count();
        seconds += elapsed;
        std::printf("voices=%d frames=%llu nonzero=%llu instructions=%llu seconds=%.6f\n", voices,
                    (unsigned long long)(frames - first), (unsigned long long)(nonzero - audible),
                    (unsigned long long)(dsp.getInstructionCounter() - instructions), elapsed);
    }
    std::printf("render=%.6fs\n", seconds);
    return nonzero == 0 ? 3 : 0;
}
