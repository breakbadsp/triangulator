#pragma once

#include <cstdint>
#include <optional>

#include "../common/target_wire.hpp"
#include "engine.hpp"
#include "exits.hpp"
#include "ingest.hpp"
#include "memory.hpp"
#include "pipeline.hpp"
#include "process.hpp"
#include "replay.hpp"
#include "resources.hpp"
#include "shared_state.hpp"

namespace triangulator::collector
{

struct LastTargetMetadata
{
  FixedText<24> session_;
  std::uint32_t pid_ = 0;
  double recorded_at_ = 0;
};

// Owns the state of one target. Storage and its sink remain shared.
struct TargetSlot
{
  TargetSlot(const Config& p_config, double p_now, Storage& p_storage,
             StorageSink& p_sink)
      : config_(p_config),
        monitor_(config_, p_now, p_sink),
        resources_(p_sink),
        recorder_(p_config.data_dir_, p_config.retention_days_,
                  p_config.replay_interval_s_),
        ingest_(p_config.sampler_ips_, monitor_, resources_, memory_, exits_,
                process_, p_storage, p_sink, &pipeline_)
  {
  }

  Config config_;
  Monitor monitor_;
  ResourceMonitor resources_;
  MemoryMonitor memory_;
  ExitMonitor exits_;
  ProcessMonitor process_;
  PipelineMonitor pipeline_;
  SnapshotRecorder recorder_;
  Ingest ingest_;
  SharedState state_;
  bool active_ = false;
  bool visible_ = false;
  bool dirty_ = true;
  bool reset_view_ = false;
  std::shared_ptr<const std::string> previous_body_;
  std::optional<LastTargetMetadata> previous_metadata_;
  std::shared_ptr<const std::string> last_body_;
  std::optional<LastTargetMetadata> last_metadata_;
  PeerText peer_;
  FixedText<64> host_;
  FixedText<32> id_;
  std::uint64_t session_ = 0;
  target_wire::Packet announcement_{};
  bool announced_ = false;
  double first_seen_ = 0;
  double last_seen_ = 0;
  double next_health_ = 0;
  bool mapping_dirty_ = false;
  std::filesystem::path replay_root_;
  bool recorder_started_ = false;
  std::shared_ptr<WatchSettings> watches_;
  std::shared_ptr<const WatchState> published_watches_;
  bool legacy_replay_ = false;
  std::uint32_t pid_ = 0;
  std::optional<Json> last_target_;
  std::uint64_t published_layout_ = 0;
  RecordingGate recording_gate_;
  std::string published_key_;
  // The view taken from the archive under published_key_. It belongs to that
  // key, so a slot that takes another key must not keep it.
  std::shared_ptr<const std::string> adopted_body_;
  // The exit that ended the target before the collector restarted, or null.
  Json adopted_exit_;
};

}  // namespace triangulator::collector
