#include "virus_abi.h"
#include "virus_params.h"
#include "../../EngineGenerator/runtime/virus_host.h"

#include "dsp56kEmu/dsp.h"
#include "firmware.inl"

#include <array>
#include <memory>

using namespace dsp56k;

namespace {
constexpr TWord externalStart = 0x20000;
constexpr TWord firmwareLimit = 0x100000;
constexpr TWord dataLimit = 0x931000;
constexpr size_t bufferedFrames = 16384;
using StereoFrame = std::array<float, 2>;
}

struct VirusInstance {
    DefaultMemoryValidator validator;
    Memory memory{validator, firmwareLimit, dataLimit, externalStart};
    Peripherals56367 y;
    Peripherals56362 x{&y};
    DSP dsp{memory, &x, &y};
    VirusHost host{};
    VirusParams *params = nullptr;
    std::array<StereoFrame, bufferedFrames> output;
    uint64_t read = 0;
    uint64_t written = 0;
    uint32_t maxBlock = 0;
    bool overflow = false;

    ~VirusInstance() { VirusParamsDestroy(params); }

    bool boot(uint32_t sampleRate);
    bool advance(size_t frames, uint64_t budget);
};

namespace {
int writeHdi(void *context, const uint32_t *words, size_t count) {
    auto& hdi = static_cast<VirusInstance*>(context)->x.getHDI08();
    const auto& queue = hdi.rxData();
    if (count > queue.capacity() - queue.size()) return 1;
    hdi.writeRX(words, count);
    return 0;
}

int submit(void *context, const uint32_t *words, size_t count) {
    auto &v = *static_cast<VirusInstance*>(context);
    return VirusHostParams(&v.host, words, count, &v, writeHdi, v.x.getHDI08().rxData().size());
}

// The local Snow input is the post-bootstrap HDI08 command stream.
bool loadFirmware(Memory& memory, TWord& entry) {
    constexpr size_t total = sizeof(firmwareWords) / sizeof(firmwareWords[0]);
    for (size_t cursor = 0; total - cursor >= 3;) {
        const auto command = firmwareWords[cursor++];
        const auto address = firmwareWords[cursor++];
        const auto count = firmwareWords[cursor++];
        if (command == 4) {
            entry = address;
            return cursor == total && entry < firmwareLimit;
        }
        const unsigned stride = command == 3 ? 2 : 1;
        if (command > 3 || address >= firmwareLimit || count > total - cursor ||
            count > (firmwareLimit - address) / stride)
            return false;
        constexpr EMemArea areas[] = {MemArea_P, MemArea_X, MemArea_Y, MemArea_Y};
        for (TWord i = 0; i < count; ++i) {
            const auto word = firmwareWords[cursor++];
            if (stride == 2) {
                memory.set(MemArea_Y, address + 2 * i, word & 0xfff000);
                memory.set(MemArea_Y, address + 2 * i + 1, (word & 0xfff) << 12);
            } else {
                memory.set(areas[command], address + i, word);
            }
        }
    }
    return false;
}
}

bool VirusInstance::advance(size_t frames, uint64_t budget) {
    const auto start = dsp.getInstructionCounter();
    while (written - read < frames) {
        if (dsp.getInstructionCounter() - start >= budget || overflow) return false;
        dsp.exec();
#ifdef ROUTE_JIT
        if (dsp.getJit().hasFailed()) return false;
#endif
    }
    return !overflow;
}

bool VirusInstance::boot(uint32_t sampleRate) {
    TWord entry;
    if (!loadFirmware(memory, entry)) return false;
    dsp.setPC(entry);
    x.getEsaiClock().setSamplerate(sampleRate);
    x.getEsaiClock().setCyclesPerSample(131000000 / (2 * sampleRate));
    // Let firmware PCTL take over before the first audio clock edge.
    x.getEsaiClock().setCyclesPerSample(0);

    const auto silent = [](uint64_t&, Audio::RxFrame& frame) {
        frame.resize(Audio::MaxSlotsPerFrame);
        for (uint32_t i = 0; i < frame.size(); ++i) frame[i].fill(0);
    };
    x.getEsai().setReadRxCallback(silent);
    y.getEsai().setReadRxCallback(silent);
    y.getEsai().setWriteTxCallback([](uint64_t&, const Audio::TxFrame&) {});
    x.getEsai().setWriteTxCallback([this](uint64_t&, const Audio::TxFrame& frame) {
        if (written - read == output.size()) {
            overflow = true;
            return;
        }
        const auto l = frame.empty() ? 0 : frame[0][0];
        const auto r = frame.size() < 2 ? 0 : frame[1][0];
        output[written++ % output.size()] = {dsp2sample<float>(l), dsp2sample<float>(r)};
        if (host.used || host.midi_count)
            VirusHostPump(&host, this, writeHdi, x.getHDI08().rxData().size(), 1);
    });
    auto& hdi = x.getHDI08();
    hdi.setWriteTxCallback([this, &hdi] { VirusHostTx(&host, hdi.readTX()); });
    hdi.setHostFlags(0, 1);
    if (VirusParamsCreate(&params, submit, this) != VIRUS_PARAMS_OK) return false;
    if (!advance(64, 400000000)) return false;
    for (size_t remaining = sampleRate / 5; remaining;) {
        const auto frames = std::min<size_t>(remaining, 256);
        if (!advance(frames, 400000000)) return false;
        read += frames;
        remaining -= frames;
    }
    return true;
}

extern "C" VirusInstance *VirusInit(const VirusConfig *config) {
    if (!config || config->abi_version != VIRUS_ABI_VERSION || (config->flags & ~VIRUS_FLAG_RAW_SINGLE) ||
        config->firmware_path || config->sample_rate < 8000 || config->sample_rate > 192000)
        return nullptr;
    try {
        auto instance = std::make_unique<VirusInstance>();
        const uint32_t requested = config->max_block_frames ? config->max_block_frames : 4096;
        instance->maxBlock = std::min<uint32_t>(requested, bufferedFrames);
        if (!instance->boot(config->sample_rate)) return nullptr;
        instance->host.raw = (config->flags & VIRUS_FLAG_RAW_SINGLE) != 0;
        VirusParamsSetRawSingle(instance->params, instance->host.raw);
        return instance.release();
    } catch (...) {
        return nullptr;
    }
}

extern "C" void VirusClose(VirusInstance *instance) { delete instance; }

extern "C" int VirusProcessBlock(VirusInstance *instance, float *left, float *right, uint32_t frames) {
    if (!instance || !left || !right) return VIRUS_ERR_ARGUMENT;
    if (frames > instance->maxBlock) return VIRUS_ERR_BLOCK_TOO_LARGE;
    for (uint32_t done = 0; done < frames;) {
        const uint32_t batch = std::min<uint32_t>(frames - done, 256);
        if (!instance->advance(batch, 400000000)) return VIRUS_ERR_DSP;
        for (uint32_t i = 0; i < batch; ++i, ++done) {
            const auto& pcm = instance->output[instance->read++ % bufferedFrames];
            left[done] = pcm[0];
            right[done] = pcm[1];
        }
    }
    return VIRUS_OK;
}

extern "C" int VirusProcessMidi(VirusInstance *instance, const uint8_t *bytes, uint32_t count) {
    if (!instance || (!bytes && count)) return VIRUS_ERR_ARGUMENT;
    return VirusHostMidi(&instance->host, bytes, count, instance, writeHdi)
        ? VIRUS_ERR_MIDI_FULL : VIRUS_OK;
}

extern "C" int VirusLoadParams(VirusInstance *instance, const uint8_t *data, size_t size) {
    if (!instance) return VIRUS_ERR_ARGUMENT;
    const auto result = LoadParams(instance->params, data, size);
    if (result == VIRUS_PARAMS_FORMAT) return VIRUS_ERR_PARAMS_FORMAT;
    return result == VIRUS_PARAMS_OK ? VIRUS_OK : VIRUS_ERR_PARAMS_TRANSPORT;
}

extern "C" int VirusSaveParams(VirusInstance *instance, uint8_t *data, size_t *size) {
    if (!instance || !size) return VIRUS_ERR_ARGUMENT;
    const auto result = SaveParams(instance->params, data, size);
    if (result == VIRUS_PARAMS_BUFFER) return VIRUS_ERR_BLOCK_TOO_LARGE;
    return result == VIRUS_PARAMS_OK ? VIRUS_OK : VIRUS_ERR_PARAMS_TRANSPORT;
}

extern "C" int VirusChangeParam(VirusInstance *instance, uint8_t page, uint8_t part, uint8_t number, uint8_t value) {
    if (!instance) return VIRUS_ERR_ARGUMENT;
    const auto result = ChangeParam(instance->params, page, part, number, value);
    if (result == VIRUS_PARAMS_ARGUMENT) return VIRUS_ERR_ARGUMENT;
    return result == VIRUS_PARAMS_OK ? VIRUS_OK : VIRUS_ERR_PARAMS_TRANSPORT;
}

#if defined(DSP56K_RECOMP_DISCOVERY) || defined(DSP56K_RECOMP_STATS)
#include "route_tools.h"
#endif
#ifdef DSP56K_RECOMP_STATS
size_t routeBlocks(const VirusInstance& instance) { return instance.dsp.recompBlockCount(); }
uint64_t routeHits(const VirusInstance& instance) { return instance.dsp.recompExecutedBlocks(); }
uint64_t routeSkippedPolls(const VirusInstance& instance) { return instance.dsp.routeSkippedPolls(); }
uint64_t routeVersionHits(const VirusInstance& instance) { return instance.dsp.m_routeVersionHits; }
uint64_t routeVersionMisses(const VirusInstance& instance) { return instance.dsp.m_routeVersionMisses; }
#endif
