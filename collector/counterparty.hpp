#pragma once

// Cross-target socket counterparty resolution, configured endpoint labels,
// and same-host parent process matching. Built on the 500 ms dashboard
// refresh path from active target slots; never runs on the UDP ingest hot
// path.

#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <vector>

#include "../common/resource_wire.hpp"
#include "config.hpp"
#include "json.hpp"

namespace triangulator::collector
{

enum class SocketTransport : std::uint8_t
{
  Tcp = 0,
  Udp
};

struct NormalizedIp
{
  bool ipv6_ = false;
  std::array<std::uint8_t, 16> bytes_{};

  friend bool operator==(const NormalizedIp&, const NormalizedIp&) = default;
};

[[nodiscard]] inline std::optional<SocketTransport> TransportOf(
    resource_wire::SocketKind p_kind) noexcept
{
  switch (p_kind)
  {
    case resource_wire::SocketKind::Tcp4:
    case resource_wire::SocketKind::Tcp6:
      return SocketTransport::Tcp;
    case resource_wire::SocketKind::Udp4:
    case resource_wire::SocketKind::Udp6:
      return SocketTransport::Udp;
    case resource_wire::SocketKind::UnixStream:
    case resource_wire::SocketKind::UnixDatagram:
    case resource_wire::SocketKind::UnixSeqpacket:
      return std::nullopt;
  }
  return std::nullopt;
}

// Normalizes IPv4, IPv6, and IPv4-mapped IPv6 addresses consistently with
// AppendEndpoint so dual-stack sockets correlate with IPv4 peers.
[[nodiscard]] inline NormalizedIp NormalizeSocketAddress(
    resource_wire::SocketKind p_kind,
    const std::array<std::uint8_t, 16>& p_address) noexcept
{
  NormalizedIp result;
  const bool ipv6 = p_kind == resource_wire::SocketKind::Tcp6 ||
                    p_kind == resource_wire::SocketKind::Udp6;
  constexpr std::array<std::uint8_t, 12> kMapped{0, 0, 0, 0, 0,    0,
                                                 0, 0, 0, 0, 0xff, 0xff};
  const bool mapped =
      ipv6 && std::equal(kMapped.begin(), kMapped.end(), p_address.begin());
  if (!ipv6 || mapped)
  {
    result.ipv6_ = false;
    const std::size_t offset = mapped ? 12 : 0;
    for (std::size_t index = 0; index < 4; ++index)
    {
      result.bytes_[index] = p_address[offset + index];
    }
    return result;
  }
  result.ipv6_ = true;
  result.bytes_ = p_address;
  return result;
}

[[nodiscard]] inline bool IsLoopbackIp(const NormalizedIp& p_ip) noexcept
{
  if (!p_ip.ipv6_)
  {
    return p_ip.bytes_[0] == 127;
  }
  constexpr std::array<std::uint8_t, 16> kIpv6Loopback{0, 0, 0, 0, 0, 0, 0, 0,
                                                       0, 0, 0, 0, 0, 0, 0, 1};
  return p_ip.bytes_ == kIpv6Loopback;
}

[[nodiscard]] inline bool IsUnspecifiedIp(const NormalizedIp& p_ip) noexcept
{
  const std::size_t length = p_ip.ipv6_ ? 16 : 4;
  for (std::size_t index = 0; index < length; ++index)
  {
    if (p_ip.bytes_[index] != 0)
    {
      return false;
    }
  }
  return true;
}

enum class CounterpartyMatch : std::uint8_t
{
  Connection = 0,
  Listener
};

struct TargetCounterparty
{
  std::string key_;
  std::string host_;
  std::string id_;
  std::uint32_t pid_ = 0;
  CounterpartyMatch match_ = CounterpartyMatch::Connection;
  std::optional<std::string> label_;
};

struct Counterparty
{
  std::optional<TargetCounterparty> target_;
  std::optional<std::string> label_;
};

struct ParentTarget
{
  std::string key_;
  std::string host_;
  std::string id_;
  std::uint32_t pid_ = 0;
};

[[nodiscard]] inline Json CounterpartyJson(const Counterparty& p_counterparty)
{
  if (p_counterparty.target_)
  {
    const auto& target = *p_counterparty.target_;
    JsonObject object{
        {"kind", "target"},
        {"key", target.key_},
        {"host", target.host_},
        {"id", target.id_},
        {"pid", target.pid_},
        {"match", target.match_ == CounterpartyMatch::Connection ? "connection"
                                                                 : "listener"}};
    if (target.label_)
    {
      object.emplace_back("label", *target.label_);
    }
    return Json(std::move(object));
  }
  if (p_counterparty.label_)
  {
    return JsonObject{{"kind", "label"}, {"label", *p_counterparty.label_}};
  }
  return Json{};
}

[[nodiscard]] inline Json ParentTargetJson(const ParentTarget& p_parent)
{
  return JsonObject{{"key", p_parent.key_},
                    {"host", p_parent.host_},
                    {"id", p_parent.id_},
                    {"pid", p_parent.pid_}};
}

// Resolves TCP/UDP socket counterparties across active monitored targets and
// configured [endpoints] labels, plus same-host parent target relationships.
// p_labels must outlive this resolver.
class CounterpartyResolver final
{
 public:
  explicit CounterpartyResolver(
      std::span<const EndpointLabel> p_labels = {}) noexcept
      : labels_(p_labels)
  {
  }

  void AddTarget(std::string_view p_key, std::string_view p_host,
                 std::string_view p_id, std::uint32_t p_pid,
                 std::span<const resource_wire::Socket> p_sockets)
  {
    const std::size_t target_index = targets_.size();
    targets_.push_back(
        {std::string{p_key}, std::string{p_host}, std::string{p_id}, p_pid});
    for (const auto& socket : p_sockets)
    {
      const auto transport = TransportOf(socket.kind_);
      if (!transport)
      {
        continue;
      }
      const auto local_ip =
          NormalizeSocketAddress(socket.kind_, socket.local_address_);
      if (!IsUnspecifiedIp(local_ip) && !IsLoopbackIp(local_ip))
      {
        RememberHostIp(p_host, local_ip);
      }
      if (socket.state_ == 10)  // LISTEN
      {
        if (*transport == SocketTransport::Tcp && socket.local_port_ != 0)
        {
          listeners_.push_back({target_index, local_ip, socket.local_port_});
        }
        continue;
      }
      if (socket.local_port_ == 0 || socket.remote_port_ == 0)
      {
        continue;
      }
      const auto remote_ip =
          NormalizeSocketAddress(socket.kind_, socket.remote_address_);
      connections_.push_back({target_index, *transport, local_ip,
                              socket.local_port_, remote_ip,
                              socket.remote_port_});
    }
  }

  [[nodiscard]] std::optional<Counterparty> ResolveSocket(
      std::string_view p_self_key, std::string_view p_self_host,
      const resource_wire::Socket& p_socket,
      std::string_view p_remote_text) const
  {
    const auto transport = TransportOf(p_socket.kind_);
    if (!transport || p_socket.state_ == 10 || p_socket.remote_port_ == 0)
    {
      return std::nullopt;
    }
    const auto local_ip =
        NormalizeSocketAddress(p_socket.kind_, p_socket.local_address_);
    const auto remote_ip =
        NormalizeSocketAddress(p_socket.kind_, p_socket.remote_address_);
    // Loopback and own-address (local_ip == remote_ip) connections never
    // leave their host, so they must not cross-link across hosts that reuse
    // private addresses such as 172.17.0.1.
    const bool same_host_only = IsLoopbackIp(local_ip) ||
                                IsLoopbackIp(remote_ip) ||
                                local_ip == remote_ip;

    // Pass 1: exact reverse 4-tuple. Check port numbers first (cheapest).
    // If the reverse 4-tuple belongs to the target itself, stop now so a
    // self-connection never falls through to a sibling worker's listener.
    const TargetEntry* best_connection = nullptr;
    for (const auto& peer : connections_)
    {
      if (peer.local_port_ != p_socket.remote_port_ ||
          peer.remote_port_ != p_socket.local_port_ ||
          peer.transport_ != *transport || peer.local_ip_ != remote_ip ||
          peer.remote_ip_ != local_ip)
      {
        continue;
      }
      const auto& target = targets_[peer.target_index_];
      if (target.key_ == p_self_key)
      {
        return std::nullopt;
      }
      if (same_host_only && target.host_ != p_self_host)
      {
        continue;
      }
      if (BetterTarget(target, best_connection, p_self_host))
      {
        best_connection = &target;
      }
    }
    const auto label = FindLabel(p_remote_text);
    if (best_connection != nullptr)
    {
      return Counterparty{
          .target_ =
              TargetCounterparty{best_connection->key_, best_connection->host_,
                                 best_connection->id_, best_connection->pid_,
                                 CounterpartyMatch::Connection, label},
          .label_ = std::nullopt};
    }

    // Pass 2: TCP LISTEN fallback when the peer's active socket is not in
    // its top-24 list.
    if (*transport == SocketTransport::Tcp)
    {
      const TargetEntry* best_listener = nullptr;
      int best_rank = 0;
      for (const auto& listener : listeners_)
      {
        if (listener.port_ != p_socket.remote_port_)
        {
          continue;
        }
        const auto& target = targets_[listener.target_index_];
        if (target.key_ == p_self_key)
        {
          continue;
        }
        if (same_host_only && target.host_ != p_self_host)
        {
          continue;
        }
        int rank = 0;
        if (IsUnspecifiedIp(listener.ip_))
        {
          // An IPv4 wildcard listener only accepts IPv4; an IPv6 wildcard
          // listener on Linux is dual-stack by default.
          if (!listener.ip_.ipv6_ && remote_ip.ipv6_)
          {
            continue;
          }
          // A wildcard listener only owns connections aimed at its host:
          // loopback or local_ip on the same host, or a non-wildcard IP
          // observed on that host's sockets. Never capture external IPs.
          const bool same_host = target.host_ == p_self_host;
          const bool targets_listener_host =
              (same_host &&
               (IsLoopbackIp(remote_ip) || remote_ip == local_ip)) ||
              HostHasIp(target.host_, remote_ip);
          if (!targets_listener_host)
          {
            continue;
          }
          rank = 1;
        }
        else if (IsLoopbackIp(listener.ip_))
        {
          if (target.host_ != p_self_host || listener.ip_ != remote_ip)
          {
            continue;
          }
          rank = 2;
        }
        else
        {
          if (listener.ip_ != remote_ip)
          {
            continue;
          }
          rank = 2;
        }
        if (rank > best_rank ||
            (rank == best_rank &&
             BetterTarget(target, best_listener, p_self_host)))
        {
          best_rank = rank;
          best_listener = &target;
        }
      }
      if (best_listener != nullptr)
      {
        return Counterparty{
            .target_ =
                TargetCounterparty{best_listener->key_, best_listener->host_,
                                   best_listener->id_, best_listener->pid_,
                                   CounterpartyMatch::Listener, label},
            .label_ = std::nullopt};
      }
    }

    if (label)
    {
      return Counterparty{.target_ = std::nullopt, .label_ = label};
    }
    return std::nullopt;
  }

  // Matches parent_pid against another monitored target on the same host.
  [[nodiscard]] std::optional<ParentTarget> ResolveParent(
      std::string_view p_self_key, std::string_view p_self_host,
      std::uint32_t p_parent_pid) const
  {
    if (p_parent_pid == 0)
    {
      return std::nullopt;
    }
    const TargetEntry* best = nullptr;
    for (const auto& target : targets_)
    {
      if (target.pid_ != p_parent_pid || target.host_ != p_self_host ||
          target.key_ == p_self_key)
      {
        continue;
      }
      if (best == nullptr || target.key_ < best->key_)
      {
        best = &target;
      }
    }
    if (best == nullptr)
    {
      return std::nullopt;
    }
    return ParentTarget{best->key_, best->host_, best->id_, best->pid_};
  }

 private:
  struct TargetEntry
  {
    std::string key_;
    std::string host_;
    std::string id_;
    std::uint32_t pid_ = 0;
  };

  struct HostIpEntry
  {
    std::string host_;
    NormalizedIp ip_;
  };

  struct ConnectionEntry
  {
    std::size_t target_index_ = 0;
    SocketTransport transport_ = SocketTransport::Tcp;
    NormalizedIp local_ip_;
    std::uint16_t local_port_ = 0;
    NormalizedIp remote_ip_;
    std::uint16_t remote_port_ = 0;
  };

  struct ListenerEntry
  {
    std::size_t target_index_ = 0;
    NormalizedIp ip_;
    std::uint16_t port_ = 0;
  };

  void RememberHostIp(std::string_view p_host, const NormalizedIp& p_ip)
  {
    for (const auto& entry : host_ips_)
    {
      if (entry.ip_ == p_ip && entry.host_ == p_host)
      {
        return;
      }
    }
    host_ips_.push_back({std::string{p_host}, p_ip});
  }

  [[nodiscard]] bool HostHasIp(std::string_view p_host,
                               const NormalizedIp& p_ip) const noexcept
  {
    for (const auto& entry : host_ips_)
    {
      if (entry.ip_ == p_ip && entry.host_ == p_host)
      {
        return true;
      }
    }
    return false;
  }

  [[nodiscard]] static bool BetterTarget(const TargetEntry& p_candidate,
                                         const TargetEntry* p_best,
                                         std::string_view p_self_host) noexcept
  {
    if (p_best == nullptr)
    {
      return true;
    }
    const bool candidate_local = p_candidate.host_ == p_self_host;
    const bool best_local = p_best->host_ == p_self_host;
    if (candidate_local != best_local)
    {
      return candidate_local;
    }
    return p_candidate.key_ < p_best->key_;
  }

  [[nodiscard]] std::optional<std::string> FindLabel(
      std::string_view p_endpoint) const
  {
    if (p_endpoint.empty())
    {
      return std::nullopt;
    }
    for (const auto& entry : labels_)
    {
      if (entry.endpoint_ == p_endpoint)
      {
        return entry.label_;
      }
    }
    return std::nullopt;
  }

  std::span<const EndpointLabel> labels_;
  std::vector<TargetEntry> targets_;
  std::vector<HostIpEntry> host_ips_;
  std::vector<ConnectionEntry> connections_;
  std::vector<ListenerEntry> listeners_;
};

}  // namespace triangulator::collector
