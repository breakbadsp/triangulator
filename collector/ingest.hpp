#pragma once

// What the collector does with one received datagram: tells the six
// datagram kinds apart by their magic (thread ticks, resource parts,
// memory-map parts, exit reports, process info and socket observations),
// checks the sender, and passes the datagram to the Monitor, the
// ResourceMonitor, the MemoryMonitor, the ExitMonitor, the ProcessMonitor or
// Storage. The main loop calls Handle() for
// each datagram. Handle() allocates nothing, except in the one-time log message
// when it pins the sampler's address.

#include <arpa/inet.h>
#include <sys/socket.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <cstring>
#include <format>
#include <limits>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

#include "../common/exit_wire.hpp"
#include "../common/memory_wire.hpp"
#include "../common/pipeline_wire.hpp"
#include "../common/process_wire.hpp"
#include "../common/resource_wire.hpp"
#include "bounded.hpp"
#include "engine.hpp"
#include "exits.hpp"
#include "log.hpp"
#include "memory.hpp"
#include "peer.hpp"
#include "pipeline.hpp"
#include "process.hpp"
#include "protocol.hpp"
#include "resources.hpp"
#include "storage.hpp"

namespace triangulator::collector
{

// A peer address as text, such as "10.0.0.1" or "::1".
class Ingest
{
 public:
  // p_sampler_ip is the configured sender address; without one, the sender
  // is pinned to the first valid datagram.
  Ingest(const std::optional<std::string>& p_sampler_ip, Monitor& p_monitor,
         ResourceMonitor& p_resources, MemoryMonitor& p_memory,
         ExitMonitor& p_exits, ProcessMonitor& p_process, Storage& p_storage,
         const StorageSink& p_sink, PipelineMonitor* p_pipeline = nullptr)
      : monitor_(p_monitor),
        resources_(p_resources),
        memory_(p_memory),
        exits_(p_exits),
        process_(p_process),
        pipeline_(p_pipeline),
        storage_(p_storage),
        sink_(p_sink)
  {
    if (p_sampler_ip)
    {
      sampler_ip_ = PeerText{*p_sampler_ip};
    }
  }

  Ingest(const std::vector<std::string>& p_sampler_ips, Monitor& p_monitor,
         ResourceMonitor& p_resources, MemoryMonitor& p_memory,
         ExitMonitor& p_exits, ProcessMonitor& p_process, Storage& p_storage,
         const StorageSink& p_sink, PipelineMonitor* p_pipeline = nullptr)
      : Ingest(std::nullopt, p_monitor, p_resources, p_memory, p_exits,
               p_process, p_storage, p_sink, p_pipeline)
  {
    for (const auto& sender : p_sampler_ips)
    {
      allowed_senders_.emplace_back(sender);
    }
    if (allowed_senders_.size() == 1)
    {
      sampler_ip_ = allowed_senders_.front();
    }
  }

  [[nodiscard]] const std::optional<PeerText>& SamplerIp() const noexcept
  {
    return sampler_ip_;
  }

  // Handles one datagram received at p_now. Returns the first storage error,
  // which stops the collector.
  [[nodiscard]] SqliteResult Handle(std::span<const std::byte> p_data,
                                    const PeerText& p_peer, double p_now)
  {
    if (p_data.size() >= 4 && std::memcmp(p_data.data(), "TRES", 4) == 0)
    {
      if (Allowed(p_peer, sampler_ip_))
      {
        if (const auto part = resource_wire::Decode(p_data))
        {
          Pin(p_peer);
          resources_.Accept(*part, p_now);
        }
        else
        {
          ++resources_.bad_parts_;
        }
      }
    }
    else if (p_data.size() >= 4 &&
             std::memcmp(p_data.data(), memory_wire::kMagic.data(), 4) == 0)
    {
      if (Allowed(p_peer, sampler_ip_))
      {
        if (const auto part = memory_wire::Decode(p_data))
        {
          Pin(p_peer);
          memory_.Accept(*part, p_now);
        }
        else
        {
          ++memory_.bad_parts_;
        }
      }
    }
    else if (p_data.size() >= 4 &&
             std::memcmp(p_data.data(), exit_wire::kMagic.data(), 4) == 0)
    {
      if (Allowed(p_peer, sampler_ip_))
      {
        if (const auto report = exit_wire::Decode(p_data))
        {
          Pin(p_peer);
          if (exits_.Accept(*report))
          {
            if (auto stored = storage_.Exit(*report); !stored)
            {
              return stored;
            }
          }
        }
        else
        {
          ++monitor_.bad_packets_;
        }
      }
    }
    else if (p_data.size() >= 4 &&
             std::memcmp(p_data.data(), pipeline_wire::kMagic.data(), 4) == 0)
    {
      if (Allowed(p_peer, sampler_ip_) && pipeline_ != nullptr)
      {
        const auto header = pipeline_wire::DecodeHeader(p_data);
        if (!header)
        {
          ++pipeline_->bad_packets_;
        }
        else if (auto stored = StorePipeline(
                     pipeline_->IsNewSession(header->session_)
                         ? std::numeric_limits<double>::infinity()
                         : std::floor(static_cast<double>(header->wall_ns_) /
                                      1e9));
                 !stored)
        {
          return stored;
        }
        else if (header->kind_ == pipeline_wire::PartKind::Schema)
        {
          if (const auto pkt = pipeline_wire::DecodeSchema(p_data))
          {
            Pin(p_peer);
            pipeline_->AcceptSchema(*pkt, p_now);
          }
          else
          {
            ++pipeline_->bad_packets_;
          }
        }
        else if (header->kind_ == pipeline_wire::PartKind::StageHist)
        {
          if (const auto pkt = pipeline_wire::DecodeStageHist(p_data))
          {
            Pin(p_peer);
            pipeline_->AcceptStageHist(*pkt, p_now);
          }
          else
          {
            ++pipeline_->bad_packets_;
          }
        }
        else if (header->kind_ == pipeline_wire::PartKind::TailSpans)
        {
          if (const auto pkt = pipeline_wire::DecodeTailSpans(p_data))
          {
            Pin(p_peer);
            const std::size_t count =
                pipeline_->AcceptTailSpans(*pkt, p_now, span_rows_);
            for (const auto& span :
                 SelectStoredSpans(std::span{span_rows_}.first(count)))
            {
              if (auto saved = storage_.PipelineSpan(span); !saved)
              {
                return saved;
              }
            }
          }
          else
          {
            ++pipeline_->bad_packets_;
          }
        }
      }
    }
    else if (p_data.size() >= 4 &&
             std::memcmp(p_data.data(), process_wire::kMagic.data(), 4) == 0)
    {
      if (Allowed(p_peer, sampler_ip_))
      {
        if (const auto info = process_wire::Decode(p_data))
        {
          Pin(p_peer);
          process_.Accept(*info);
        }
        else
        {
          ++monitor_.bad_packets_;
        }
      }
    }
    else if (Allowed(p_peer, sampler_ip_))
    {
      if (const auto packet = Decode(p_data))
      {
        Pin(p_peer);
        monitor_.Accept(*packet, p_now);
      }
      else
      {
        ++monitor_.bad_packets_;
      }
    }
    return sink_.Status();
  }

  // Stores the pipeline rows that started before p_before. A datagram passes
  // the start of its second, so a row never covers two: the dashboard would
  // show the second one as empty. The main loop also calls this, because a
  // target that ended sends nothing that would.
  [[nodiscard]] SqliteResult StorePipeline(double p_before)
  {
    while (pipeline_ != nullptr)
    {
      const auto row = pipeline_->TakePending(p_before);
      if (!row)
      {
        break;
      }
      if (auto stored = storage_.PipelineStage(*row); !stored)
      {
        return stored;
      }
    }
    return {};
  }

 private:
  Monitor& monitor_;
  ResourceMonitor& resources_;
  MemoryMonitor& memory_;
  ExitMonitor& exits_;
  ProcessMonitor& process_;
  PipelineMonitor* pipeline_ = nullptr;
  Storage& storage_;
  const StorageSink& sink_;
  std::optional<PeerText> sampler_ip_;
  std::array<PipelineSpanRow, pipeline_wire::kMaxTailSpansPerPart> span_rows_{};

  std::vector<PeerText> allowed_senders_;

  [[nodiscard]] bool Allowed(const PeerText& p_peer,
                             const std::optional<PeerText>& p_pinned) const
  {
    if (!allowed_senders_.empty())
    {
      return std::ranges::find(allowed_senders_, p_peer) !=
             allowed_senders_.end();
    }
    return !p_pinned || p_peer == *p_pinned;
  }

  void Pin(const PeerText& p_peer)
  {
    // A sender list is the filter; there is nothing to pin.
    if (allowed_senders_.empty() && !sampler_ip_)
    {
      sampler_ip_ = p_peer;
      Log(LogLevel::Info,
          std::format("Pinned sampler source to {}", p_peer.View()));
    }
  }
};

}  // namespace triangulator::collector
