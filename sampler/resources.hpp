#pragma once

// The resource probe: what the target's threads share. It reads, without
// privileges, pressure stall information for the host and the target's
// cgroup, the target's descriptors and storage I/O, the queues and buffers of
// the target's own sockets (sock_diag, matched by inode through
// /proc/PID/fd), and the drop and overflow counters of its network
// namespace. The sampler runs it at a slower rate than thread ticks.

#include <fcntl.h>
#include <unistd.h>

#include <algorithm>
#include <array>
#include <cerrno>
#include <cstring>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <tuple>
#include <utility>
#include <vector>

#include "io.hpp"
#include "resource_parsing.hpp"
#include "socket_diag.hpp"

namespace triangulator
{

using resource_wire::Field;

// Pressure stall files. The host paths are fixed, so they are built here,
// not on each sample. The cgroup paths depend on the target's cgroup.
namespace pressure_files
{
inline constexpr std::array<std::string_view, 3> kResources{"cpu", "memory",
                                                            "io"};
// Null-terminated, as the open call needs.
inline constexpr std::array<const char*, 3> kHostPaths{
    "/proc/pressure/cpu", "/proc/pressure/memory", "/proc/pressure/io"};
// Summary fields per resource: some avg10, some total, full avg10, full
// total.
inline constexpr std::size_t kFieldsPerResource = 4;
inline constexpr std::size_t kHostFirst = Field("host_cpu_some_avg10");
inline constexpr std::size_t kCgroupFirst = Field("cgroup_cpu_some_avg10");

// Each path names its resource, and each resource's four fields sit where
// the sampler stores them: first field plus resource index times four.
[[nodiscard]] consteval bool LayoutMatches()
{
  constexpr std::array<std::string_view, kFieldsPerResource> kSuffixes{
      "some_avg10", "some_total", "full_avg10", "full_total"};
  for (std::size_t index = 0; index < kResources.size(); ++index)
  {
    const auto resource = std::string{kResources[index]};
    const std::string_view path = kHostPaths[index];
    if (path != "/proc/pressure/" + resource)
    {
      return false;
    }
    for (std::size_t part = 0; part < kSuffixes.size(); ++part)
    {
      const auto offset = index * kFieldsPerResource + part;
      const auto suffix = "_" + resource + "_" + std::string{kSuffixes[part]};
      if (Field("host" + suffix) != kHostFirst + offset ||
          Field("cgroup" + suffix) != kCgroupFirst + offset)
      {
        return false;
      }
    }
  }
  return true;
}
static_assert(LayoutMatches());
}  // namespace pressure_files

// cgroup_ and sockets_ view the probe's storage. They stay valid until the
// probe's next Sample().
struct ResourceSample
{
  resource_wire::SummaryValues summary_ = resource_wire::EmptySummary();
  resource_wire::Flags flags_ = resource_wire::Flags::None;
  std::string_view cgroup_;
  // The target's fullest sockets first, at most kMaxSockets.
  std::span<const resource_wire::Socket> sockets_;
};

// How full a socket's buffers are, 0 (empty) to 1 (at its limit): the
// receive buffer, the send buffer or, for a listener, the accept backlog.
[[nodiscard]] constexpr double Fullness(const resource_wire::Socket& p_socket)
{
  if (p_socket.state_ == std::to_underlying(SocketState::Listen))
  {
    return p_socket.tx_queue_ ? static_cast<double>(p_socket.rx_queue_) /
                                    static_cast<double>(p_socket.tx_queue_)
                              : 0;
  }
  const double received = p_socket.rcvbuf_
                              ? static_cast<double>(p_socket.rmem_alloc_) /
                                    static_cast<double>(p_socket.rcvbuf_)
                              : 0;
  const double sent = p_socket.sndbuf_
                          ? static_cast<double>(std::max(
                                p_socket.wmem_queued_, p_socket.wmem_alloc_)) /
                                static_cast<double>(p_socket.sndbuf_)
                          : 0;
  return std::max(received, sent);
}

static_assert(
    []
    {
      resource_wire::Socket socket{};
      socket.rcvbuf_ = 200;
      socket.rmem_alloc_ = 50;
      socket.sndbuf_ = 100;
      socket.wmem_queued_ = 60;
      const bool buffers = Fullness(socket) == 0.6;
      socket.state_ = std::to_underlying(SocketState::Listen);
      socket.rx_queue_ = 1;
      socket.tx_queue_ = 4;
      return buffers && Fullness(socket) == 0.25;
    }());

// Keeps the kMaxSockets sockets most worth a look: buffer fullness, then
// queued bytes, then drops. The storage is fixed. It is a heap whose front
// is the least full socket kept, so a fuller socket replaces that one.
class FullestSockets
{
 public:
  void Clear() noexcept
  {
    size_ = 0;
    truncated_ = false;
  }

  void Add(const resource_wire::Socket& p_socket)
  {
    if (size_ < sockets_.size())
    {
      sockets_[size_++] = p_socket;
      std::ranges::push_heap(Kept(), Fuller);
      return;
    }
    truncated_ = true;
    if (Fuller(p_socket, sockets_.front()))
    {
      std::ranges::pop_heap(sockets_, Fuller);
      sockets_.back() = p_socket;
      std::ranges::push_heap(sockets_, Fuller);
    }
  }

  // The kept sockets, fullest first. Add nothing after this until Clear().
  [[nodiscard]] std::span<const resource_wire::Socket> Sorted()
  {
    std::ranges::sort(Kept(), Fuller);
    return Kept();
  }

  // Mutable view of the sorted kept sockets for final per-socket annotation.
  [[nodiscard]] std::span<resource_wire::Socket> MutableSorted()
  {
    std::ranges::sort(Kept(), Fuller);
    return Kept();
  }

  [[nodiscard]] std::span<const resource_wire::Socket> KeptView() const noexcept
  {
    return std::span{sockets_}.first(size_);
  }

  // Whether sockets were cut because more than kMaxSockets were added.
  [[nodiscard]] bool Truncated() const noexcept
  {
    return truncated_;
  }

 private:
  [[nodiscard]] std::span<resource_wire::Socket> Kept() noexcept
  {
    return std::span{sockets_}.first(size_);
  }

  [[nodiscard]] static bool Fuller(const resource_wire::Socket& p_left,
                                   const resource_wire::Socket& p_right)
  {
    const auto key = [](const resource_wire::Socket& p_socket)
    {
      return std::tuple{Fullness(p_socket),
                        std::uint64_t{p_socket.rx_queue_} + p_socket.tx_queue_,
                        p_socket.drops_, p_socket.total_retrans_};
    };
    const auto left = key(p_left);
    const auto right = key(p_right);
    return left != right ? left > right : p_left.fd_ < p_right.fd_;
  }

  std::array<resource_wire::Socket, resource_wire::kMaxSockets> sockets_{};
  std::size_t size_ = 0;
  bool truncated_ = false;
};

// /proc/meminfo, read for all targets. A target's sample copies the values,
// so the file is read at most once for each p_max_age, not once for each
// target.
class HostMemoryProbe
{
 public:
  // Reads the file unless the values are younger than p_max_age. A failed
  // read leaves the values unavailable.
  void Refresh(Nanoseconds p_now, Nanoseconds p_max_age)
  {
    if (read_ && p_now - read_at_ < p_max_age)
    {
      return;
    }
    read_ = true;
    read_at_ = p_now;
    values_.fill(resource_wire::kUnavailable);
    if (const auto text = ReadAtStart(OpenReadonly("/proc/meminfo"), buffer_))
    {
      ParseHostMemory(*text, values_);
    }
  }

  void CopyTo(resource_wire::SummaryValues& p_summary) const noexcept
  {
    using resource_wire::Field;
    for (std::size_t field = Field("host_mem_total_bytes");
         field <= Field("host_swap_free_bytes"); ++field)
    {
      p_summary[field] = values_[field];
    }
  }

 private:
  // Uninitialized on purpose: ReadAtStart only exposes bytes written by pread.
  std::array<char, 8192> buffer_;
  resource_wire::SummaryValues values_ = resource_wire::EmptySummary();
  Nanoseconds read_at_{0};
  bool read_ = false;
};

// What the shared socket cache remembers about one target between samples.
// Kept per target, so one ResourceProbe can serve all targets in turn.
struct ResourceTargetState
{
  // Fingerprint of the socket inodes that the target's last live dump could
  // not list (e.g. AF_NETLINK or unbound UDP sockets); nullopt before the
  // first. Identities, not a count: a target that swaps an unlistable socket
  // for a new listable one keeps the count. State left from another process
  // is harmless, because its inodes differ and force a live dump.
  std::optional<std::uint64_t> unlisted_;
  // Age of the TCP4 and TCP6 data in the last sample that had them.
  std::array<std::optional<Nanoseconds>, 2> tcp_ages_{};
  std::optional<Nanoseconds> sampled_at_;
};

[[nodiscard]] inline Nanoseconds MonotonicNow()
{
  return ClockNow(CLOCK_MONOTONIC);
}

// Controls shared sock_diag caching in ResourceProbe::Sample(). The defaults
// run the direct target-filtered path with zero cross-target state.
struct ResourceSampleOptions
{
  // The sample's own monotonic timestamp, so cache ages are relative to it.
  Nanoseconds now_{0};
  // Share sock_diag dumps across targets confirmed to be in the sampler's
  // network namespace. Enable only when multiple live targets share a
  // multi-slot bucket so a single-target host keeps the target-filtered path.
  bool share_sockets_ = false;
  // Drop cached socket families before sampling (set at deterministic bucket
  // boundaries in the heavy-scan round-robin cycle).
  bool refresh_socket_cache_ = false;
  ResourceTargetState* target_state_ = nullptr;
  // Measures how long after now_ each family is dumped. Tests replace it.
  Nanoseconds (*clock_)() = MonotonicNow;
  // Forces the optional peer-only dual-stack dump to fail (for tests).
  bool fail_peer_only_dump_ = false;
};

// Number of consecutive resource-scan positions in a heavy-scan cycle that
// share one sock_diag snapshot before refreshing. Bounded so cached sockets
// stay within min(p_resource_interval / 2, p_max_age), and deterministic by
// cycle position so every target keeps the same sample age across consecutive
// cycles (avoiding wall-clock boundary jitter on tcp_info deltas).
[[nodiscard]] constexpr std::size_t SocketCacheBucketSize(
    Nanoseconds p_resource_interval, Nanoseconds p_tick,
    Nanoseconds p_max_age = std::chrono::seconds{1}) noexcept
{
  if (p_resource_interval <= Nanoseconds{0} || p_tick <= Nanoseconds{0})
  {
    return 1;
  }
  const auto max_age = std::min(p_resource_interval / 2, p_max_age);
  if (max_age < p_tick)
  {
    return 1;
  }
  return std::max<std::size_t>(1, static_cast<std::size_t>(max_age / p_tick));
}

static_assert(SocketCacheBucketSize(std::chrono::seconds{2},
                                    std::chrono::milliseconds{200}) == 5);
static_assert(SocketCacheBucketSize(std::chrono::seconds{2},
                                    std::chrono::seconds{1}) == 1);
static_assert(SocketCacheBucketSize(std::chrono::seconds{1},
                                    std::chrono::milliseconds{200}) == 2);
static_assert(SocketCacheBucketSize(std::chrono::seconds{2},
                                    std::chrono::milliseconds{100}) == 10);
static_assert(SocketCacheBucketSize(std::chrono::seconds{60},
                                    std::chrono::milliseconds{200}) == 5);

// Bounds on the shared resumable /proc peer-process scan. Exposed so tests
// can exercise multi-step resumption, truncation, cooldown, and TTL expiry.
struct PeerScanBounds
{
  std::size_t max_entries_per_step_ = 512;
  std::size_t max_links_per_step_ = 512;
  std::size_t max_links_per_proc_ = 512;
  Nanoseconds cache_ttl_ = std::chrono::seconds{10};
  Nanoseconds negative_cache_ttl_ = std::chrono::seconds{60};
  Nanoseconds pass_cooldown_ = std::chrono::seconds{30};
};

class ResourceProbe final
{
 public:
  // Descriptor links read per sample. A process with more descriptors is
  // still counted, but sockets past this many are not matched.
  static constexpr std::size_t kMaxDescriptorLinks = 4096;
  static constexpr std::size_t kDiagBufferSize = 65536;
  // A shared dump older than this is taken again. Buckets are shorter, so
  // only a delayed sampler reaches it.
  static constexpr Nanoseconds kMaxSocketCacheAge = std::chrono::seconds{1};
  // TCP limited-time percentages divide by the time between samples. When the
  // age of the data moved by more than 1/20 of that time, they are off by
  // more than 5 % and are left out.
  static constexpr int kMaxAgeShiftDivisor = 20;
  // Backoff before retrying cache population for a family whose namespace
  // socket count exceeded its fixed buffer.
  static constexpr Nanoseconds kSocketOverflowBackoff =
      std::chrono::seconds{10};
  // Fixed capacities for local peer-process lookup (allocated once at startup).
  static constexpr std::size_t kMaxPeerIndex = 8192;
  static constexpr std::size_t kPeerCacheCapacity = 256;
  static constexpr std::size_t kMaxPendingPeerInodes = 64;
  // Per-family socket cache capacities reserved once at startup (8,192
  // sockets, ~1.25 MiB total across the single shared ResourceProbe).
  static constexpr std::array<std::size_t, 5> kSocketCacheCapacities{
      4096,  // AF_UNIX
      512,   // UDP4
      512,   // UDP6
      2048,  // TCP4
      1024,  // TCP6
  };

  // All of the probe's heap storage is allocated here, at startup.
  ResourceProbe() : ResourceProbe(kSocketCacheCapacities)
  {
  }

  // Explicit capacities and scan bounds for tests exercising overflow,
  // backoff, resumption, cooldown, and TTL expiry without thousands of OS
  // sockets or waiting real seconds.
  explicit ResourceProbe(std::array<std::size_t, 5> p_socket_cache_capacities,
                         PeerScanBounds p_peer_bounds = {})
      : diag_buffer_(kDiagBufferSize), peer_bounds_(p_peer_bounds)
  {
    socket_fds_.reserve(kMaxDescriptorLinks);
    peer_index_.reserve(kMaxPeerIndex);
    unix_peers_.reserve(kMaxDescriptorLinks);
    for (std::size_t index = 0; index < socket_cache_.size(); ++index)
    {
      socket_cache_[index].capacity_ = p_socket_cache_capacities[index];
      socket_cache_[index].sockets_.reserve(p_socket_cache_capacities[index]);
    }
  }

  // Drops cached socket snapshots while keeping overflow backoff intact.
  void InvalidateSocketCache() noexcept
  {
    for (auto& family : socket_cache_)
    {
      family.sockets_.clear();
      family.valid_ = false;
    }
  }

  // Drops cached socket snapshots and clears overflow backoff (for reload).
  void ResetSocketCache() noexcept
  {
    for (auto& family : socket_cache_)
    {
      family.sockets_.clear();
      family.valid_ = false;
      family.overflowed_ = false;
      family.overflowed_at_ = Nanoseconds{0};
    }
    peer_inode_cache_ = {};
    pending_peers_ = {};
    pending_peer_count_ = 0;
    pending_peer_evict_ = 0;
    peer_fd_dir_.reset();
    peer_proc_dir_.reset();
    peer_fd_pid_ = 0;
    peer_fd_comm_.reset();
    peer_fd_links_ = 0;
    has_peer_pass_ = false;
  }

  [[nodiscard]] std::uint64_t SocketDiagDumps() const noexcept
  {
    return diag_dumps_;
  }
  [[nodiscard]] std::uint64_t SocketCacheHits() const noexcept
  {
    return cache_hits_;
  }
  [[nodiscard]] std::uint64_t SocketCacheOverflows() const noexcept
  {
    return cache_overflows_;
  }
  [[nodiscard]] std::uint64_t PeerScanSteps() const noexcept
  {
    return peer_scan_steps_;
  }
  [[nodiscard]] std::uint64_t PeerScanPasses() const noexcept
  {
    return peer_scan_passes_;
  }

  // The result views the probe's storage until the next call.
  [[nodiscard]] ResourceSample Sample(int p_pid, const HostMemoryProbe& p_host)
  {
    return Sample(p_pid, p_host, ResourceSampleOptions{});
  }

  [[nodiscard]] ResourceSample Sample(int p_pid, const HostMemoryProbe& p_host,
                                      const ResourceSampleOptions& p_options)
  {
    if (p_options.refresh_socket_cache_)
    {
      InvalidateSocketCache();
    }
    started_ = p_options.clock_();
    ResourceSample sample;
    p_host.CopyTo(sample.summary_);
    ReadPressure(p_pid, sample);
    ReadDescriptors(p_pid, sample);
    ReadProcessIo(p_pid, sample);
    ReadProcessMemory(p_pid, sample);
    ReadCgroupLimits(sample);
    const auto same_namespace = SameNetworkNamespace(p_pid);
    if (same_namespace == false)
    {
      sample.flags_ =
          sample.flags_ | resource_wire::Flags::OtherNetworkNamespace;
    }
    else
    {
      ReadSockets(p_pid, same_namespace, p_options, sample);
      ReadSocketLimits(sample);
    }
    ReadNamespaceCounters(p_pid, sample);
    return sample;
  }

 private:
  using Flags = resource_wire::Flags;

  static constexpr std::size_t kTcpStates = Field("tcp_established");
  static_assert(Field("tcp_closing") == kTcpStates + 9);
  static constexpr std::array<std::string_view, 5> kFamilyNames{
      "unix", "udp4", "udp6", "tcp4", "tcp6"};

  // A socket descriptor of the target, found by the socket's inode.
  struct SocketFd
  {
    std::uint64_t inode_;
    std::uint32_t fd_;
    bool matched_ = false;  // listed by the current sample's dumps
  };

  static constexpr std::size_t kFirstTcpFamily = 3;

  struct CachedSocket
  {
    resource_wire::Socket socket_{};
    std::uint64_t peer_inode_ = 0;
  };

  struct SocketFamilyCache
  {
    std::vector<CachedSocket> sockets_;
    Nanoseconds captured_at_{0};
    std::size_t capacity_ = 0;
    bool valid_ = false;
    bool overflowed_ = false;
    Nanoseconds overflowed_at_{0};
  };

  struct PeerInodeEntry
  {
    std::uint64_t inode_ = 0;
    std::uint32_t pid_ = 0;  // 0 = negative entry (unreadable or absent)
    std::uint32_t fd_ = 0;   // descriptor used for cheap O(1) revalidation
    std::array<char, 16> comm_{};
    Nanoseconds cached_at_{0};
    bool valid_ = false;
  };

  struct PendingPeerInode
  {
    std::uint64_t inode_ = 0;
    bool in_active_pass_ = false;
  };

  struct NormalizedIp
  {
    bool ipv6_ = false;
    std::array<std::uint8_t, 16> bytes_{};

    friend bool operator==(const NormalizedIp&, const NormalizedIp&) = default;
  };

  [[nodiscard]] static NormalizedIp NormalizeSocketAddress(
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

  [[nodiscard]] static bool IsLoopbackIp(const NormalizedIp& p_ip) noexcept
  {
    if (!p_ip.ipv6_)
    {
      return p_ip.bytes_[0] == 127;
    }
    constexpr std::array<std::uint8_t, 16> kIpv6Loopback{
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1};
    return p_ip.bytes_ == kIpv6Loopback;
  }

  [[nodiscard]] static bool IsUnspecifiedIp(const NormalizedIp& p_ip) noexcept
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

  [[nodiscard]] static bool IsTcpKind(resource_wire::SocketKind p_kind) noexcept
  {
    return p_kind == resource_wire::SocketKind::Tcp4 ||
           p_kind == resource_wire::SocketKind::Tcp6;
  }

  [[nodiscard]] static std::string_view CommView(
      const std::array<char, 16>& p_comm) noexcept
  {
    return {p_comm.data(), ::strnlen(p_comm.data(), p_comm.size())};
  }

  // Contents of p_path, valid until the next read, or nullopt.
  [[nodiscard]] std::optional<std::string_view> Read(const char* p_path)
  {
    return ReadAtStart(OpenReadonly(p_path), buffer_);
  }

  void StorePressure(std::size_t p_first, std::string_view p_text,
                     resource_wire::SummaryValues& p_summary)
  {
    const auto pressure = ParsePressure(p_text);
    if (pressure.some_)
    {
      p_summary[p_first] = pressure.some_->avg10_hundredths_;
      p_summary[p_first + 1] = pressure.some_->total_us_;
    }
    if (pressure.full_)
    {
      p_summary[p_first + 2] = pressure.full_->avg10_hundredths_;
      p_summary[p_first + 3] = pressure.full_->total_us_;
    }
  }

  void ReadPressure(int p_pid, ResourceSample& p_sample)
  {
    for (std::size_t index = 0; index < pressure_files::kHostPaths.size();
         ++index)
    {
      if (const auto text = Read(pressure_files::kHostPaths[index]))
      {
        StorePressure(pressure_files::kHostFirst +
                          index * pressure_files::kFieldsPerResource,
                      *text, p_sample.summary_);
      }
    }
    const auto cgroups = Read(FixedString{"/proc/{}/cgroup", p_pid}.CStr());
    const auto path = cgroups.and_then(ParseCgroupPath);
    if (!path)
    {
      return;
    }
    // Copy the path: it views buffer_, which the next Read() overwrites. A
    // path too long for FixedString becomes empty, and is skipped.
    cgroup_.Format("{}", *path);
    p_sample.cgroup_ = cgroup_.View();
    if (p_sample.cgroup_.empty())
    {
      return;
    }
    for (std::size_t index = 0; index < pressure_files::kResources.size();
         ++index)
    {
      if (const auto text =
              Read(FixedString{"/sys/fs/cgroup{}/{}.pressure", p_sample.cgroup_,
                               pressure_files::kResources[index]}
                       .CStr()))
      {
        StorePressure(pressure_files::kCgroupFirst +
                          index * pressure_files::kFieldsPerResource,
                      *text, p_sample.summary_);
      }
    }
  }

  // Counts the descriptors and remembers which are sockets, by inode.
  void ReadDescriptors(int p_pid, ResourceSample& p_sample)
  {
    auto& summary = p_sample.summary_;
    socket_fds_.clear();
    links_hidden_ = false;
    if (const auto limits = Read(FixedString{"/proc/{}/limits", p_pid}.CStr())
                                .and_then(ParseDescriptorLimits))
    {
      summary[Field("fd_soft_limit")] = limits->soft_;
      summary[Field("fd_hard_limit")] = limits->hard_;
    }
    Directory directory{FixedString{"/proc/{}/fd", p_pid}.CStr()};
    if (!directory)
    {
      links_hidden_ = true;
      p_sample.flags_ = p_sample.flags_ | Flags::DescriptorsHidden;
      return;
    }
    std::uint64_t open = 0;
    std::uint64_t sockets = 0;
    std::array<char, 64> link;
    for (;;)
    {
      const auto next = directory.Next();
      if (!next)
      {
        // A partial count is not sent as complete; the values stay
        // unavailable and no socket is matched to the target.
        socket_fds_.clear();
        return;
      }
      if (!*next)
      {
        break;
      }
      const auto entry = *next;
      const auto fd = ParseNumber<std::uint32_t>(*entry);
      if (!fd)
      {
        continue;
      }
      ++open;
      if (links_hidden_ || open > kMaxDescriptorLinks)
      {
        continue;
      }
      // entry views a NUL-terminated name, so data() is a C string.
      const auto length =
          ::readlinkat(directory.Fd(), entry->data(), link.data(), link.size());
      if (length < 0)
      {
        // EACCES/EPERM: not dumpable or another user. ENOENT: closed since
        // readdir.
        links_hidden_ = errno == EACCES || errno == EPERM;
        continue;
      }
      const std::string_view target{link.data(),
                                    static_cast<std::size_t>(length)};
      if (target.starts_with("socket:[") && target.ends_with(']'))
      {
        if (const auto inode =
                ParseNumber<std::uint64_t>(target.substr(8, target.size() - 9)))
        {
          ++sockets;
          // Within capacity: at most kMaxDescriptorLinks links are read.
          socket_fds_.push_back({*inode, *fd});
        }
      }
    }
    // Sort for binary search by inode. A socket open on several
    // descriptors keeps the lowest one.
    std::ranges::sort(socket_fds_, {},
                      [](const SocketFd& p_entry)
                      {
                        return std::pair{p_entry.inode_, p_entry.fd_};
                      });
    const auto duplicates =
        std::ranges::unique(socket_fds_, {}, &SocketFd::inode_);
    socket_fds_.erase(duplicates.begin(), duplicates.end());
    summary[Field("fd_open")] = open;
    if (links_hidden_)
    {
      p_sample.flags_ = p_sample.flags_ | Flags::DescriptorsHidden;
      return;
    }
    if (open > kMaxDescriptorLinks)
    {
      p_sample.flags_ = p_sample.flags_ | Flags::DescriptorScanTruncated;
      return;
    }
    summary[Field("fd_sockets")] = sockets;
  }

  void ReadProcessMemory(int p_pid, ResourceSample& p_sample)
  {
    const auto text = Read(FixedString{"/proc/{}/status", p_pid}.CStr());
    if (!text)
    {
      return;
    }
    ParseProcessMemory(*text, p_sample.summary_);
  }

  // The target's own cgroup (ancestors' limits are not followed): memory
  // use and limits, OOM kills, CPU quota and throttling, process count.
  void ReadCgroupLimits(ResourceSample& p_sample)
  {
    if (p_sample.cgroup_.empty())
    {
      return;
    }
    auto& summary = p_sample.summary_;
    const auto path = [&](std::string_view p_file)
    {
      return FixedString{"/sys/fs/cgroup{}/{}", p_sample.cgroup_, p_file};
    };
    const auto number = [&](std::string_view p_file, std::size_t p_field)
    {
      if (const auto text = Read(path(p_file).CStr()))
      {
        summary[p_field] =
            ParseCgroupNumber(*text).value_or(resource_wire::kUnavailable);
      }
    };
    number("memory.current", Field("cgroup_memory_current"));
    number("memory.max", Field("cgroup_memory_max"));
    number("memory.high", Field("cgroup_memory_high"));
    number("pids.current", Field("cgroup_pids_current"));
    number("pids.max", Field("cgroup_pids_max"));
    if (const auto text = Read(path("memory.events").CStr()))
    {
      summary[Field("cgroup_memory_max_events")] =
          FindKeyValue(*text, "max").value_or(resource_wire::kUnavailable);
      summary[Field("cgroup_memory_oom_kill")] =
          FindKeyValue(*text, "oom_kill").value_or(resource_wire::kUnavailable);
    }
    if (const auto text = Read(path("cpu.max").CStr()).and_then(ParseCpuMax))
    {
      summary[Field("cgroup_cpu_period_us")] = text->period_us_;
      summary[Field("cgroup_cpu_quota_us")] =
          text->quota_us_.value_or(resource_wire::kUnavailable);
    }
    if (const auto text = Read(path("cpu.stat").CStr()))
    {
      for (const auto& [key, field] :
           {std::pair{"nr_periods", Field("cgroup_cpu_nr_periods")},
            std::pair{"nr_throttled", Field("cgroup_cpu_nr_throttled")},
            std::pair{"throttled_usec", Field("cgroup_cpu_throttled_usec")}})
      {
        summary[field] =
            FindKeyValue(*text, key).value_or(resource_wire::kUnavailable);
      }
    }
  }

  void ReadProcessIo(int p_pid, ResourceSample& p_sample)
  {
    const auto text = Read(FixedString{"/proc/{}/io", p_pid}.CStr());
    if (!text)
    {
      return;
    }
    ParseProcessIo(*text, p_sample.summary_);
  }

  // nullopt when either namespace link is unreadable; the inode match then
  // decides (sockets of another namespace simply never match).
  [[nodiscard]] static std::optional<bool> SameNetworkNamespace(int p_pid)
  {
    std::array<char, 64> own{};
    std::array<char, 64> target{};
    const auto own_length =
        ::readlink("/proc/self/ns/net", own.data(), own.size());
    const auto target_length =
        ::readlink(FixedString{"/proc/{}/ns/net", p_pid}.CStr(), target.data(),
                   target.size());
    if (own_length <= 0 || target_length <= 0)
    {
      return std::nullopt;
    }
    return std::string_view{own.data(), static_cast<std::size_t>(own_length)} ==
           std::string_view{target.data(),
                            static_cast<std::size_t>(target_length)};
  }

  [[nodiscard]] bool EnsureDiag(ResourceSample& p_sample)
  {
    if (diag_)
    {
      return true;
    }
    auto opened = SocketDiag::Open(diag_buffer_);
    if (!opened)
    {
      Fail(p_sample, "open", opened.error());
      return false;
    }
    diag_.emplace(std::move(*opened));
    return true;
  }

  // Starts matching the target's sockets from nothing.
  void ClearMatches()
  {
    fullest_.Clear();
    tcp_ages_ = {};
    for (auto& entry : socket_fds_)
    {
      entry.matched_ = false;
    }
  }

  // The time of a dump that starts now, on the scale of the sample's own
  // timestamp. Reads before the dump can stall, and that time counts too.
  [[nodiscard]] Nanoseconds DumpTime(
      const ResourceSampleOptions& p_options) const
  {
    return p_options.now_ + (p_options.clock_() - started_);
  }

  // Records the age of a family's data, negative when it was dumped after
  // the sample's timestamp. Returns whether the collector can
  // still divide the growth of its counters by the time between samples.
  [[nodiscard]] bool NoteAge(std::size_t p_family_index, Nanoseconds p_age,
                             const ResourceSampleOptions& p_options)
  {
    if (p_family_index < kFirstTcpFamily)
    {
      return true;
    }
    const auto tcp_index = p_family_index - kFirstTcpFamily;
    tcp_ages_[tcp_index] = p_age;
    const auto* state = p_options.target_state_;
    if (state == nullptr || !state->sampled_at_ || !state->tcp_ages_[tcp_index])
    {
      return true;
    }
    const auto shift = std::chrono::abs(p_age - *state->tcp_ages_[tcp_index]);
    return shift * kMaxAgeShiftDivisor <= p_options.now_ - *state->sampled_at_;
  }

  void AddSocket(resource_wire::Socket p_socket, SocketFd& p_entry,
                 bool p_rates_usable, resource_wire::SummaryValues& p_totals)
  {
    p_entry.matched_ = true;
    p_socket.fd_ = p_entry.fd_;
    if (!p_rates_usable)
    {
      // The collector shows no percentage without this flag.
      p_socket.flags_ &= static_cast<decltype(p_socket.flags_)>(
          ~std::to_underlying(resource_wire::SocketFlags::TcpLimited));
    }
    CountSocket(p_totals, p_socket);
    fullest_.Add(p_socket);
  }

  // FNV-1a over the inodes that no dump listed, in inode order.
  [[nodiscard]] std::uint64_t UnlistedFingerprint() const noexcept
  {
    std::uint64_t hash = 14695981039346656037ULL;
    for (const auto& entry : socket_fds_)
    {
      if (!entry.matched_)
      {
        hash = (hash ^ entry.inode_) * 1099511628211ULL;
      }
    }
    return hash;
  }

  void RecordPeerSummary(const InetPeerSummary& p_summary) noexcept
  {
    if (peer_index_.size() < kMaxPeerIndex)
    {
      peer_index_.push_back(p_summary);
    }
  }

  void RecordUnixPeer(std::uint64_t p_inode,
                      std::uint64_t p_peer_inode) noexcept
  {
    if (p_peer_inode != 0 && unix_peers_.size() < kMaxDescriptorLinks)
    {
      unix_peers_.push_back({p_inode, p_peer_inode});
    }
  }

  // Finds the peer socket's inode in the same network namespace using the
  // sockets already dumped by sock_diag (UNIX_DIAG_PEER for AF_UNIX, reverse
  // 4-tuple or TCP LISTEN fallback for TCP/UDP). Returns 0 if no local peer.
  [[nodiscard]] std::uint64_t FindPeerInode(
      const resource_wire::Socket& p_socket, bool p_use_cache) const noexcept
  {
    if (p_socket.state_ == std::to_underlying(SocketState::Listen))
    {
      return 0;
    }
    if (resource_wire::IsUnix(p_socket.kind_))
    {
      for (const auto& [inode, peer_inode] : unix_peers_)
      {
        if (inode == p_socket.inode_)
        {
          return peer_inode;
        }
      }
      return 0;
    }
    if (p_socket.remote_port_ == 0)
    {
      return 0;
    }
    const bool tcp = IsTcpKind(p_socket.kind_);
    const auto local_ip =
        NormalizeSocketAddress(p_socket.kind_, p_socket.local_address_);
    const auto remote_ip =
        NormalizeSocketAddress(p_socket.kind_, p_socket.remote_address_);
    const bool local_dest = IsLoopbackIp(remote_ip) || remote_ip == local_ip;
    std::uint64_t exact_match = 0;
    std::uint64_t best_listener = 0;
    int best_rank = 0;
    const auto inspect = [&](resource_wire::SocketKind p_kind,
                             std::uint8_t p_state, std::uint64_t p_inode,
                             const std::array<std::uint8_t, 16>& p_local_addr,
                             std::uint16_t p_local_port,
                             const std::array<std::uint8_t, 16>& p_remote_addr,
                             std::uint16_t p_remote_port) noexcept
    {
      if (exact_match != 0 || p_inode == 0 || resource_wire::IsUnix(p_kind) ||
          IsTcpKind(p_kind) != tcp)
      {
        return;
      }
      if (p_state != std::to_underlying(SocketState::Listen))
      {
        if (p_inode == p_socket.inode_ ||
            p_local_port != p_socket.remote_port_ ||
            p_remote_port != p_socket.local_port_)
        {
          return;
        }
        if (NormalizeSocketAddress(p_kind, p_local_addr) == remote_ip &&
            NormalizeSocketAddress(p_kind, p_remote_addr) == local_ip)
        {
          exact_match = p_inode;
        }
        return;
      }
      if (!tcp || p_local_port != p_socket.remote_port_)
      {
        return;
      }
      const auto cand_ip = NormalizeSocketAddress(p_kind, p_local_addr);
      int rank = 0;
      if (!IsUnspecifiedIp(cand_ip))
      {
        if (cand_ip == remote_ip)
        {
          rank = 2;
        }
      }
      else if ((cand_ip.ipv6_ || !remote_ip.ipv6_) && local_dest)
      {
        rank = 1;
      }
      if (rank > best_rank)
      {
        best_rank = rank;
        best_listener = p_inode;
      }
    };
    if (p_use_cache)
    {
      for (std::size_t family = 1; family < socket_cache_.size(); ++family)
      {
        if (!socket_cache_[family].valid_)
        {
          continue;
        }
        for (const auto& entry : socket_cache_[family].sockets_)
        {
          const auto& s = entry.socket_;
          inspect(s.kind_, s.state_, s.inode_, s.local_address_, s.local_port_,
                  s.remote_address_, s.remote_port_);
          if (exact_match != 0)
          {
            return exact_match;
          }
        }
      }
    }
    for (const auto& s : peer_index_)
    {
      inspect(s.kind_, s.state_, s.inode_, s.local_address_, s.local_port_,
              s.remote_address_, s.remote_port_);
      if (exact_match != 0)
      {
        return exact_match;
      }
    }
    return best_listener;
  }

  // Whether an already-matched IPv4 socket connecting to a same-host address
  // still lacks a peer and could match a dual-stack IPv6 peer in p_family.
  [[nodiscard]] bool NeedsDualStackPeer(std::size_t p_family_index,
                                        bool p_use_cache) const noexcept
  {
    if (p_family_index != 2 && p_family_index != 4)
    {
      return false;
    }
    const auto v4_kind = p_family_index == 2 ? resource_wire::SocketKind::Udp4
                                             : resource_wire::SocketKind::Tcp4;
    for (const auto& socket : fullest_.KeptView())
    {
      if (socket.kind_ != v4_kind ||
          socket.state_ == std::to_underlying(SocketState::Listen) ||
          socket.remote_port_ == 0)
      {
        continue;
      }
      const auto local_ip =
          NormalizeSocketAddress(socket.kind_, socket.local_address_);
      const auto remote_ip =
          NormalizeSocketAddress(socket.kind_, socket.remote_address_);
      if ((IsLoopbackIp(remote_ip) || remote_ip == local_ip) &&
          FindPeerInode(socket, p_use_cache) == 0)
      {
        return true;
      }
    }
    return false;
  }

  [[nodiscard]] static std::optional<std::array<char, 16>> ReadProcessComm(
      int p_pid)
  {
    std::array<char, 64> text_buffer;
    const auto text = ReadAtStart(
        OpenReadonly(FixedString{"/proc/{}/comm", p_pid}.CStr()), text_buffer);
    if (!text)
    {
      return std::nullopt;
    }
    std::string_view name = *text;
    if (name.ends_with('\n'))
    {
      name.remove_suffix(1);
    }
    if (name.empty())
    {
      return std::nullopt;
    }
    std::array<char, 16> comm{};
    const auto length = std::min(name.size(), comm.size() - 1);
    std::memcpy(comm.data(), name.data(), length);
    return comm;
  }

  [[nodiscard]] Nanoseconds PeerEntryTtl(
      const PeerInodeEntry& p_entry) const noexcept
  {
    return p_entry.pid_ != 0 ? peer_bounds_.cache_ttl_
                             : peer_bounds_.negative_cache_ttl_;
  }

  [[nodiscard]] bool PeerEntryFresh(const PeerInodeEntry& p_entry,
                                    Nanoseconds p_now) const noexcept
  {
    return p_entry.valid_ && p_now >= p_entry.cached_at_ &&
           p_now - p_entry.cached_at_ <= PeerEntryTtl(p_entry);
  }

  [[nodiscard]] PeerInodeEntry* FindPeerCacheEntry(
      std::uint64_t p_inode) noexcept
  {
    for (auto& entry : peer_inode_cache_)
    {
      if (entry.valid_ && entry.inode_ == p_inode)
      {
        return &entry;
      }
    }
    return nullptr;
  }

  // Cheap O(1) revalidation of an expired positive cache entry: checks the
  // cached /proc/<pid>/fd/<fd> symlink and refreshes /proc/<pid>/comm without
  // walking /proc. Returns true if the entry is still valid and renewed.
  [[nodiscard]] bool RevalidatePeerEntry(PeerInodeEntry& p_entry,
                                         Nanoseconds p_now)
  {
    if (!p_entry.valid_ || p_entry.pid_ == 0)
    {
      return false;
    }
    std::array<char, 64> link;
    const auto length = ::readlink(
        FixedString{"/proc/{}/fd/{}", p_entry.pid_, p_entry.fd_}.CStr(),
        link.data(), link.size());
    if (length <= 0)
    {
      return false;
    }
    const std::string_view target{link.data(),
                                  static_cast<std::size_t>(length)};
    if (!target.starts_with("socket:[") || !target.ends_with(']'))
    {
      return false;
    }
    const auto inode =
        ParseNumber<std::uint64_t>(target.substr(8, target.size() - 9));
    if (!inode || *inode != p_entry.inode_)
    {
      return false;
    }
    const auto comm = ReadProcessComm(static_cast<int>(p_entry.pid_));
    if (!comm)
    {
      return false;
    }
    p_entry.comm_ = *comm;
    p_entry.cached_at_ = p_now;
    return true;
  }

  [[nodiscard]] const PeerInodeEntry* LookupPeerCache(
      std::uint64_t p_inode, Nanoseconds p_now) const noexcept
  {
    for (const auto& entry : peer_inode_cache_)
    {
      if (entry.inode_ == p_inode && PeerEntryFresh(entry, p_now))
      {
        return &entry;
      }
    }
    return nullptr;
  }

  void StorePeerCache(std::uint64_t p_inode, std::uint32_t p_pid,
                      std::uint32_t p_fd, const std::array<char, 16>& p_comm,
                      Nanoseconds p_now) noexcept
  {
    PeerInodeEntry* slot = nullptr;
    bool slot_reusable = false;
    for (auto& entry : peer_inode_cache_)
    {
      if (entry.valid_ && entry.inode_ == p_inode)
      {
        slot = &entry;
        break;
      }
      const bool reusable = !PeerEntryFresh(entry, p_now);
      if (reusable)
      {
        if (!slot_reusable)
        {
          slot = &entry;
          slot_reusable = true;
        }
      }
      else if (!slot_reusable &&
               (slot == nullptr || entry.cached_at_ < slot->cached_at_))
      {
        slot = &entry;
      }
    }
    if (slot != nullptr)
    {
      slot->inode_ = p_inode;
      slot->pid_ = p_pid;
      slot->fd_ = p_fd;
      slot->comm_ = p_comm;
      slot->cached_at_ = p_now;
      slot->valid_ = true;
    }
  }

  void EnqueuePendingPeer(std::uint64_t p_inode) noexcept
  {
    for (std::size_t idx = 0; idx < pending_peer_count_; ++idx)
    {
      if (pending_peers_[idx].inode_ == p_inode)
      {
        return;
      }
    }
    if (pending_peer_count_ < pending_peers_.size())
    {
      pending_peers_[pending_peer_count_++] = {p_inode, false};
      return;
    }
    pending_peers_[pending_peer_evict_] = {p_inode, false};
    pending_peer_evict_ = (pending_peer_evict_ + 1) % pending_peers_.size();
  }

  [[nodiscard]] bool IsPendingPeer(std::uint64_t p_inode) const noexcept
  {
    for (std::size_t idx = 0; idx < pending_peer_count_; ++idx)
    {
      if (pending_peers_[idx].inode_ == p_inode)
      {
        return true;
      }
    }
    return false;
  }

  void RemovePendingPeer(std::uint64_t p_inode) noexcept
  {
    for (std::size_t idx = 0; idx < pending_peer_count_; ++idx)
    {
      if (pending_peers_[idx].inode_ == p_inode)
      {
        pending_peers_[idx] = pending_peers_[--pending_peer_count_];
        return;
      }
    }
  }

  // Matches any queued peer inodes against the target's already-read
  // socket_fds_, resolving monitored peers without touching /proc again.
  void ResolvePendingFromOwnSockets(int p_pid, Nanoseconds p_now)
  {
    if (pending_peer_count_ == 0 || socket_fds_.empty())
    {
      return;
    }
    std::optional<std::array<char, 16>> own_comm;
    std::size_t idx = 0;
    while (idx < pending_peer_count_)
    {
      const auto inode = pending_peers_[idx].inode_;
      const auto found =
          std::ranges::lower_bound(socket_fds_, inode, {}, &SocketFd::inode_);
      if (found == socket_fds_.end() || found->inode_ != inode)
      {
        ++idx;
        continue;
      }
      if (!own_comm)
      {
        own_comm = ReadProcessComm(p_pid);
        if (!own_comm)
        {
          return;
        }
      }
      StorePeerCache(inode, static_cast<std::uint32_t>(p_pid), found->fd_,
                     *own_comm, p_now);
      pending_peers_[idx] = pending_peers_[--pending_peer_count_];
    }
    if (pending_peer_count_ == 0)
    {
      peer_fd_dir_.reset();
      peer_proc_dir_.reset();
      peer_fd_pid_ = 0;
      peer_fd_comm_.reset();
      peer_fd_links_ = 0;
    }
  }

  // Advances one shared resumable /proc/<pid>/fd pass across all targets by
  // at most max_entries_per_step_ /proc entries and max_links_per_step_
  // readlinkat calls. Allocates nothing.
  void StepPeerProcScan(Nanoseconds p_now)
  {
    if (pending_peer_count_ == 0)
    {
      peer_fd_dir_.reset();
      peer_proc_dir_.reset();
      peer_fd_pid_ = 0;
      peer_fd_comm_.reset();
      peer_fd_links_ = 0;
      return;
    }
    if (!peer_proc_dir_)
    {
      if (has_peer_pass_ && p_now >= peer_pass_end_ &&
          p_now < peer_next_pass_at_)
      {
        return;
      }
      peer_proc_dir_.emplace("/proc");
      if (!*peer_proc_dir_)
      {
        peer_proc_dir_.reset();
        return;
      }
      for (std::size_t idx = 0; idx < pending_peer_count_; ++idx)
      {
        pending_peers_[idx].in_active_pass_ = true;
      }
    }
    ++peer_scan_steps_;
    std::size_t entries_this_step = 0;
    std::size_t links_this_step = 0;
    std::array<char, 64> link;
    while (pending_peer_count_ > 0)
    {
      if (peer_fd_dir_)
      {
        while (pending_peer_count_ > 0)
        {
          if (peer_fd_links_ >= peer_bounds_.max_links_per_proc_)
          {
            peer_fd_dir_.reset();
            peer_fd_pid_ = 0;
            peer_fd_comm_.reset();
            peer_fd_links_ = 0;
            break;
          }
          if (links_this_step >= peer_bounds_.max_links_per_step_)
          {
            return;
          }
          const auto next_fd = peer_fd_dir_->Next();
          if (!next_fd || !*next_fd)
          {
            peer_fd_dir_.reset();
            peer_fd_pid_ = 0;
            peer_fd_comm_.reset();
            peer_fd_links_ = 0;
            break;
          }
          const auto fd_num = ParseNumber<std::uint32_t>(**next_fd);
          if (!fd_num)
          {
            continue;
          }
          ++links_this_step;
          ++peer_fd_links_;
          const auto length = ::readlinkat(
              peer_fd_dir_->Fd(), (*next_fd)->data(), link.data(), link.size());
          if (length <= 0)
          {
            if (errno == EACCES || errno == EPERM)
            {
              peer_fd_dir_.reset();
              peer_fd_pid_ = 0;
              peer_fd_comm_.reset();
              peer_fd_links_ = 0;
              break;
            }
            continue;
          }
          const std::string_view target{link.data(),
                                        static_cast<std::size_t>(length)};
          if (!target.starts_with("socket:[") || !target.ends_with(']'))
          {
            continue;
          }
          const auto inode =
              ParseNumber<std::uint64_t>(target.substr(8, target.size() - 9));
          if (!inode || !IsPendingPeer(*inode))
          {
            continue;
          }
          if (!peer_fd_comm_)
          {
            peer_fd_comm_ = ReadProcessComm(peer_fd_pid_);
            if (!peer_fd_comm_)
            {
              peer_fd_dir_.reset();
              peer_fd_pid_ = 0;
              peer_fd_links_ = 0;
              break;
            }
          }
          StorePeerCache(*inode, static_cast<std::uint32_t>(peer_fd_pid_),
                         *fd_num, *peer_fd_comm_, p_now);
          RemovePendingPeer(*inode);
          if (pending_peer_count_ == 0)
          {
            peer_fd_dir_.reset();
            peer_proc_dir_.reset();
            peer_fd_pid_ = 0;
            peer_fd_comm_.reset();
            peer_fd_links_ = 0;
            return;
          }
        }
        continue;
      }
      if (entries_this_step >= peer_bounds_.max_entries_per_step_)
      {
        return;
      }
      const auto next_proc = peer_proc_dir_->Next();
      if (!next_proc)
      {
        peer_proc_dir_.reset();
        return;
      }
      if (!*next_proc)
      {
        ++peer_scan_passes_;
        peer_proc_dir_.reset();
        // Every inode queued before this pass began was not found anywhere in
        // /proc; negatively cache it so unreadable or closed peers back off.
        std::size_t idx = 0;
        while (idx < pending_peer_count_)
        {
          if (pending_peers_[idx].in_active_pass_)
          {
            StorePeerCache(pending_peers_[idx].inode_, 0, 0, {}, p_now);
            pending_peers_[idx] = pending_peers_[--pending_peer_count_];
          }
          else
          {
            ++idx;
          }
        }
        has_peer_pass_ = true;
        peer_pass_end_ = p_now;
        peer_next_pass_at_ = p_now + peer_bounds_.pass_cooldown_;
        return;
      }
      ++entries_this_step;
      const auto pid = ParseNumber<int>(**next_proc);
      if (!pid || *pid <= 0)
      {
        continue;
      }
      peer_fd_dir_.emplace(FixedString{"/proc/{}/fd", *pid}.CStr());
      if (!*peer_fd_dir_)
      {
        peer_fd_dir_.reset();
        continue;
      }
      peer_fd_pid_ = *pid;
      peer_fd_comm_.reset();
      peer_fd_links_ = 0;
    }
  }

  void ResolvePeerProcesses(int p_pid, bool p_use_cache, Nanoseconds p_now,
                            std::span<resource_wire::Socket> p_sockets)
  {
    ResolvePendingFromOwnSockets(p_pid, p_now);
    std::array<std::uint64_t, resource_wire::kMaxSockets> peer_inodes{};
    std::optional<std::array<char, 16>> self_comm;
    bool self_comm_checked = false;
    bool has_unresolved = false;

    for (std::size_t index = 0; index < p_sockets.size(); ++index)
    {
      const auto peer_inode = FindPeerInode(p_sockets[index], p_use_cache);
      peer_inodes[index] = peer_inode;
      if (peer_inode == 0)
      {
        continue;
      }
      // Self-connection (peer socket owned by this target): no /proc scan.
      if (std::ranges::binary_search(socket_fds_, peer_inode, {},
                                     &SocketFd::inode_))
      {
        if (!self_comm_checked)
        {
          self_comm_checked = true;
          self_comm = ReadProcessComm(p_pid);
        }
        if (self_comm)
        {
          p_sockets[index].SetPeerProcess(static_cast<std::uint32_t>(p_pid),
                                          CommView(*self_comm));
        }
        continue;
      }
      if (auto* cached = FindPeerCacheEntry(peer_inode))
      {
        if (PeerEntryFresh(*cached, p_now))
        {
          if (cached->pid_ != 0)
          {
            p_sockets[index].SetPeerProcess(cached->pid_,
                                            CommView(cached->comm_));
          }
          continue;
        }
        if (cached->pid_ != 0 && RevalidatePeerEntry(*cached, p_now))
        {
          p_sockets[index].SetPeerProcess(cached->pid_,
                                          CommView(cached->comm_));
          continue;
        }
      }
      EnqueuePendingPeer(peer_inode);
      has_unresolved = true;
    }

    if (has_unresolved || pending_peer_count_ > 0)
    {
      StepPeerProcScan(p_now);
    }

    for (std::size_t index = 0; index < p_sockets.size(); ++index)
    {
      if (peer_inodes[index] == 0 ||
          resource_wire::HasFlag(p_sockets[index].flags_,
                                 resource_wire::SocketFlags::PeerProcess))
      {
        continue;
      }
      if (const auto* cached = LookupPeerCache(peer_inodes[index], p_now);
          cached != nullptr && cached->pid_ != 0)
      {
        p_sockets[index].SetPeerProcess(cached->pid_, CommView(cached->comm_));
      }
    }
  }

  // Optional peer-only dual-stack lookup (UDP6 for UDP4, TCP6 for TCP4).
  // Failures are ignored so an already-complete socket sample is never lost.
  void DumpPeerOnlyFamily(std::size_t p_family_index,
                          const ResourceSampleOptions& p_options)
  {
    constexpr std::array<std::pair<int, int>, 4> kInetFamilies{
        std::pair{AF_INET, IPPROTO_UDP}, std::pair{AF_INET6, IPPROTO_UDP},
        std::pair{AF_INET, IPPROTO_TCP}, std::pair{AF_INET6, IPPROTO_TCP}};
    if (p_family_index == 0 || p_family_index > kInetFamilies.size())
    {
      return;
    }
    if (p_options.fail_peer_only_dump_)
    {
      diag_.reset();
      return;
    }
    if (!diag_)
    {
      auto opened = SocketDiag::Open(diag_buffer_);
      if (!opened)
      {
        return;
      }
      diag_.emplace(std::move(*opened));
    }
    const auto [family, protocol] = kInetFamilies[p_family_index - 1];
    ++diag_dumps_;
    const auto dumped = diag_->DumpInetFiltered(
        static_cast<std::uint8_t>(family), static_cast<std::uint8_t>(protocol),
        [](std::uint64_t) noexcept
        {
          return false;
        },
        [](const resource_wire::Socket&) noexcept
        {
        },
        [&](const InetPeerSummary& p_summary) noexcept
        {
          RecordPeerSummary(p_summary);
        });
    if (!dumped && dumped.error() != EAFNOSUPPORT && dumped.error() != ENOENT)
    {
      diag_.reset();
    }
  }

  void FinishSockets(int p_pid, resource_wire::SummaryValues& p_totals,
                     std::uint64_t p_matched, bool p_use_cache,
                     const ResourceSampleOptions& p_options,
                     ResourceSample& p_sample)
  {
    if (auto* state = p_options.target_state_)
    {
      state->unlisted_ = UnlistedFingerprint();
      state->sampled_at_ = p_options.now_;
      state->tcp_ages_ = tcp_ages_;
    }
    p_totals[Field("sockets_matched")] = p_matched;
    p_totals[Field("sockets_unmatched")] =
        socket_fds_.size() -
        std::min<std::uint64_t>(socket_fds_.size(), p_matched);
    p_sample.summary_ = p_totals;
    const auto kept = fullest_.MutableSorted();
    const auto peer_now =
        p_options.now_ > Nanoseconds{0} ? p_options.now_ : started_;
    ResolvePeerProcesses(p_pid, p_use_cache, peer_now, kept);
    p_sample.sockets_ = kept;
    if (fullest_.Truncated())
    {
      p_sample.flags_ = p_sample.flags_ | Flags::SocketsTruncated;
    }
  }

  void MatchCachedFamily(const SocketFamilyCache& p_cache, bool p_rates_usable,
                         resource_wire::SummaryValues& p_totals,
                         std::uint64_t& p_matched)
  {
    ++cache_hits_;
    for (auto& entry : socket_fds_)
    {
      auto found =
          std::ranges::lower_bound(p_cache.sockets_, entry.inode_, {},
                                   [](const CachedSocket& p_cached) noexcept
                                   {
                                     return p_cached.socket_.inode_;
                                   });
      while (found != p_cache.sockets_.end() &&
             found->socket_.inode_ == entry.inode_)
      {
        ++p_matched;
        if (found->peer_inode_ != 0)
        {
          RecordUnixPeer(found->socket_.inode_, found->peer_inode_);
        }
        AddSocket(found->socket_, entry, p_rates_usable, p_totals);
        ++found;
      }
    }
  }

  // Runs one family dump (index 0 = UNIX, 1..4 = UDP4, UDP6, TCP4, TCP6)
  // against the shared cache. Returns false on a fatal dump error (after
  // calling Fail()).
  [[nodiscard]] bool DumpOrMatchFamily(std::size_t p_family_index,
                                       const ResourceSampleOptions& p_options,
                                       ResourceSample& p_sample,
                                       resource_wire::SummaryValues& p_totals,
                                       std::uint64_t& p_matched,
                                       bool& p_used_cached_family)
  {
    constexpr std::array<std::pair<int, int>, 4> kInetFamilies{
        std::pair{AF_INET, IPPROTO_UDP}, std::pair{AF_INET6, IPPROTO_UDP},
        std::pair{AF_INET, IPPROTO_TCP}, std::pair{AF_INET6, IPPROTO_TCP}};
    auto& cache = socket_cache_[p_family_index];
    const auto now = p_options.now_;
    const auto age = now - cache.captured_at_;
    if (cache.valid_ && age >= Nanoseconds{0} && age <= kMaxSocketCacheAge)
    {
      p_used_cached_family = true;
      const bool rates_usable = NoteAge(p_family_index, age, p_options);
      MatchCachedFamily(cache, rates_usable, p_totals, p_matched);
      return true;
    }
    if (!EnsureDiag(p_sample))
    {
      return false;
    }
    const bool backed_off = cache.overflowed_ && now >= cache.overflowed_at_ &&
                            now - cache.overflowed_at_ < kSocketOverflowBackoff;
    const bool populate_cache = !backed_off && cache.capacity_ > 0;
    if (populate_cache)
    {
      cache.sockets_.clear();
      cache.valid_ = false;
      cache.overflowed_ = false;
    }
    const auto dumped_at = DumpTime(p_options);
    const bool rates_usable =
        NoteAge(p_family_index, now - dumped_at, p_options);
    SocketFd* target_entry = nullptr;
    bool overflowed = false;
    const auto match_inode = [&](std::uint64_t p_inode) noexcept -> bool
    {
      // Kernel sockets with inode 0 (e.g. closing or anonymous Unix entries)
      // cannot match any /proc/PID/fd socket:[inode] link.
      if (p_inode == 0)
      {
        return false;
      }
      const auto found =
          std::ranges::lower_bound(socket_fds_, p_inode, {}, &SocketFd::inode_);
      const bool target_hit =
          found != socket_fds_.end() && found->inode_ == p_inode;
      target_entry = target_hit ? &*found : nullptr;
      if (!populate_cache)
      {
        return target_hit;
      }
      if (!overflowed && cache.sockets_.size() < cache.capacity_)
      {
        return true;
      }
      overflowed = true;
      return target_hit;
    };
    const auto keep_unix =
        [&](const resource_wire::Socket& p_socket, std::uint64_t p_peer_inode)
    {
      if (populate_cache && !overflowed)
      {
        cache.sockets_.push_back({p_socket, p_peer_inode});
      }
      if (target_entry != nullptr)
      {
        ++p_matched;
        RecordUnixPeer(p_socket.inode_, p_peer_inode);
        AddSocket(p_socket, *target_entry, rates_usable, p_totals);
      }
    };
    const auto keep_inet = [&](const resource_wire::Socket& p_socket)
    {
      if (populate_cache && !overflowed)
      {
        cache.sockets_.push_back({p_socket, 0});
      }
      if (target_entry != nullptr)
      {
        ++p_matched;
        AddSocket(p_socket, *target_entry, rates_usable, p_totals);
      }
    };
    const auto record_summary = [&](const InetPeerSummary& p_summary) noexcept
    {
      if (!populate_cache || overflowed)
      {
        RecordPeerSummary(p_summary);
      }
    };
    ++diag_dumps_;
    if (p_family_index == 0)
    {
      if (auto dumped = diag_->DumpUnixFiltered(match_inode, keep_unix);
          !dumped && dumped.error() != ENOENT)
      {
        if (populate_cache)
        {
          cache.sockets_.clear();
        }
        Fail(p_sample, "unix dump", dumped.error());
        return false;
      }
    }
    else
    {
      const auto [family, protocol] = kInetFamilies[p_family_index - 1];
      if (auto dumped =
              diag_->DumpInetFiltered(static_cast<std::uint8_t>(family),
                                      static_cast<std::uint8_t>(protocol),
                                      match_inode, keep_inet, record_summary);
          !dumped && dumped.error() != EAFNOSUPPORT && dumped.error() != ENOENT)
      {
        if (populate_cache)
        {
          cache.sockets_.clear();
        }
        Fail(p_sample, "inet dump", dumped.error());
        return false;
      }
    }
    if (populate_cache)
    {
      if (overflowed)
      {
        // Keep the entries collected before overflow for local peer lookup
        // in this sample before clearing the shared cache.
        if (p_family_index > 0)
        {
          for (const auto& cached : cache.sockets_)
          {
            const auto& s = cached.socket_;
            if (s.inode_ != 0 &&
                (s.state_ == std::to_underlying(SocketState::Listen) ||
                 (s.local_port_ != 0 && s.remote_port_ != 0)))
            {
              RecordPeerSummary(
                  InetPeerSummary{.kind_ = s.kind_,
                                  .state_ = s.state_,
                                  .local_port_ = s.local_port_,
                                  .remote_port_ = s.remote_port_,
                                  .inode_ = s.inode_,
                                  .local_address_ = s.local_address_,
                                  .remote_address_ = s.remote_address_});
            }
          }
        }
        cache.sockets_.clear();
        cache.valid_ = false;
        cache.overflowed_ = true;
        cache.overflowed_at_ = now;
        ++cache_overflows_;
        logger_.Warn(
            "shared {} sock_diag cache exceeded {} sockets; using "
            "per-target filtering for {} s",
            kFamilyNames[p_family_index], cache.capacity_,
            std::chrono::duration_cast<std::chrono::seconds>(
                kSocketOverflowBackoff)
                .count());
      }
      else
      {
        std::ranges::sort(cache.sockets_, {},
                          [](const CachedSocket& p_cached) noexcept
                          {
                            return p_cached.socket_.inode_;
                          });
        cache.captured_at_ = dumped_at;
        cache.valid_ = true;
        cache.overflowed_ = false;
      }
    }
    return true;
  }

  // Dumps the families and keeps only the target's sockets.
  void ReadSocketsDirect(int p_pid, const ResourceSampleOptions& p_options,
                         ResourceSample& p_sample)
  {
    auto totals = p_sample.summary_;
    ClearSocketTotals(totals);
    std::uint64_t matched = 0;
    ClearMatches();
    peer_index_.clear();
    unix_peers_.clear();
    if (!EnsureDiag(p_sample))
    {
      return;
    }
    // Keep the matched descriptor between the inode pre-filter and the full
    // attribute decode, avoiding a second binary search per matched socket.
    SocketFd* matched_entry = nullptr;
    bool rates_usable = true;
    const auto match_inode = [&](std::uint64_t p_inode) noexcept -> bool
    {
      const auto found =
          std::ranges::lower_bound(socket_fds_, p_inode, {}, &SocketFd::inode_);
      if (found != socket_fds_.end() && found->inode_ == p_inode)
      {
        matched_entry = &*found;
        return true;
      }
      return false;
    };
    const auto keep_unix =
        [&](const resource_wire::Socket& p_socket, std::uint64_t p_peer_inode)
    {
      ++matched;
      RecordUnixPeer(p_socket.inode_, p_peer_inode);
      AddSocket(p_socket, *matched_entry, rates_usable, totals);
    };
    const auto keep_inet = [&](const resource_wire::Socket& p_socket)
    {
      ++matched;
      AddSocket(p_socket, *matched_entry, rates_usable, totals);
    };
    const auto record_summary = [&](const InetPeerSummary& p_summary) noexcept
    {
      RecordPeerSummary(p_summary);
    };
    // Dump cheap families first (UNIX ~0.17 ms, UDP ~0.02 ms) before TCP4
    // and TCP6 (~1.2-1.7 ms each for the kernel ehash table walk). Once
    // every deduplicated socket inode of the target has been matched, skip
    // the remaining families unless a local IPv4 socket needs a dual-stack
    // IPv6 peer lookup.
    ++diag_dumps_;
    if (auto dumped = diag_->DumpUnixFiltered(match_inode, keep_unix);
        !dumped && dumped.error() != ENOENT)
    {
      Fail(p_sample, "unix dump", dumped.error());
      return;
    }
    std::size_t family_index = 0;
    for (const auto& [family, protocol] :
         {std::pair{AF_INET, IPPROTO_UDP}, std::pair{AF_INET6, IPPROTO_UDP},
          std::pair{AF_INET, IPPROTO_TCP}, std::pair{AF_INET6, IPPROTO_TCP}})
    {
      ++family_index;
      if (matched >= socket_fds_.size())
      {
        if (NeedsDualStackPeer(family_index, false))
        {
          DumpPeerOnlyFamily(family_index, p_options);
        }
        break;
      }
      rates_usable = NoteAge(family_index, p_options.now_ - DumpTime(p_options),
                             p_options);
      ++diag_dumps_;
      if (auto dumped =
              diag_->DumpInetFiltered(static_cast<std::uint8_t>(family),
                                      static_cast<std::uint8_t>(protocol),
                                      match_inode, keep_inet, record_summary);
          !dumped)
      {
        // EAFNOSUPPORT/ENOENT: no IPv6 or no UDP diag module; nothing of
        // that kind exists to list.
        if (dumped.error() != EAFNOSUPPORT && dumped.error() != ENOENT)
        {
          Fail(p_sample, "inet dump", dumped.error());
          return;
        }
      }
    }
    FinishSockets(p_pid, totals, matched, false, p_options, p_sample);
  }

  void ReadSockets(int p_pid, std::optional<bool> p_same_namespace,
                   const ResourceSampleOptions& p_options,
                   ResourceSample& p_sample)
  {
    if (links_hidden_ ||
        p_sample.summary_[Field("fd_sockets")] == resource_wire::kUnavailable)
    {
      return;
    }
    if (socket_fds_.empty())
    {
      ClearSocketTotals(p_sample.summary_);
      p_sample.summary_[Field("sockets_matched")] = 0;
      p_sample.summary_[Field("sockets_unmatched")] = 0;
      return;
    }
    // Share dumps only across targets confirmed to be in the sampler's own
    // network namespace (never when ns/net was unreadable).
    const bool use_cache = p_options.share_sockets_ && p_same_namespace == true;
    if (!use_cache)
    {
      ReadSocketsDirect(p_pid, p_options, p_sample);
      return;
    }
    // Count into a copy, so a failed dump leaves the totals unavailable.
    auto totals = p_sample.summary_;
    ClearSocketTotals(totals);
    std::uint64_t matched = 0;
    bool used_cached_family = false;
    ClearMatches();
    peer_index_.clear();
    unix_peers_.clear();
    for (std::size_t family = 0; family < socket_cache_.size(); ++family)
    {
      if (matched >= socket_fds_.size())
      {
        if ((family == 2 || family == 4) && !socket_cache_[family].valid_ &&
            NeedsDualStackPeer(family, true))
        {
          DumpPeerOnlyFamily(family, p_options);
        }
        break;
      }
      if (!DumpOrMatchFamily(family, p_options, p_sample, totals, matched,
                             used_cached_family))
      {
        return;
      }
    }
    const auto* state = p_options.target_state_;
    if (used_cached_family && matched < socket_fds_.size() &&
        (state == nullptr || state->unlisted_ != UnlistedFingerprint()))
    {
      // A socket that this target's last live dump did not already fail to
      // list: probably opened after the shared dump, so look now.
      ReadSocketsDirect(p_pid, p_options, p_sample);
      return;
    }
    FinishSockets(p_pid, totals, matched, true, p_options, p_sample);
  }

  void Fail(ResourceSample& p_sample, std::string_view p_step, int p_error)
  {
    diag_.reset();  // reopen next time, in case the socket is the problem
    p_sample.flags_ = p_sample.flags_ | Flags::SocketDiagFailed;
    logger_.Warn("sock_diag {} failed: {}; socket queues omitted", p_step,
                 p_error);
  }

  // Socket totals and TCP state counts start at zero.
  static void ClearSocketTotals(resource_wire::SummaryValues& p_summary)
  {
    constexpr std::array<std::size_t, 14> kTotals{
        Field("tcp_sockets"),   Field("tcp_listeners"),  Field("tcp_rx_queue"),
        Field("tcp_tx_queue"),  Field("tcp_drops"),      Field("udp_sockets"),
        Field("udp_rx_queue"),  Field("udp_tx_queue"),   Field("udp_drops"),
        Field("unix_sockets"),  Field("unix_listeners"), Field("unix_rx_queue"),
        Field("unix_tx_queue"), Field("unix_drops")};
    for (const auto field : kTotals)
    {
      p_summary[field] = 0;
    }
    for (std::size_t field = kTcpStates; field <= kTcpStates + 9; ++field)
    {
      p_summary[field] = 0;
    }
  }

  // Adds one matched socket to the totals and TCP state counts.
  static void CountSocket(resource_wire::SummaryValues& p_summary,
                          const resource_wire::Socket& p_socket)
  {
    using resource_wire::SocketKind;
    // Each kind's fields start with its socket count; UDP has no listeners.
    static_assert(Field("tcp_drops") == Field("tcp_sockets") + 4);
    static_assert(Field("udp_drops") == Field("udp_sockets") + 3);
    static_assert(Field("unix_drops") == Field("unix_sockets") + 4);
    constexpr std::array<std::size_t, 3> kFirst{
        Field("tcp_sockets"), Field("udp_sockets"), Field("unix_sockets")};
    const bool tcp = p_socket.kind_ == SocketKind::Tcp4 ||
                     p_socket.kind_ == SocketKind::Tcp6;
    const bool udp = p_socket.kind_ == SocketKind::Udp4 ||
                     p_socket.kind_ == SocketKind::Udp6;
    const auto first = kFirst[tcp ? 0 : udp ? 1 : 2];
    const bool listener =
        p_socket.state_ == std::to_underlying(SocketState::Listen);
    // UDP has no listeners field: its fields after "sockets" are queues.
    ++p_summary[first];
    const auto queues = udp ? first + 1 : first + 2;
    if (listener && !udp)
    {
      ++p_summary[first + 1];
    }
    else
    {
      p_summary[queues] += p_socket.rx_queue_;
      p_summary[queues + 1] += p_socket.tx_queue_;
    }
    p_summary[queues + 2] += p_socket.drops_;
    // States 1..11 without TIME_WAIT (6), which no descriptor owns.
    if (tcp && p_socket.state_ >= 1 && p_socket.state_ <= 11 &&
        p_socket.state_ != std::to_underlying(SocketState::TimeWait))
    {
      const auto offset =
          p_socket.state_ < 6 ? p_socket.state_ - 1 : p_socket.state_ - 2;
      ++p_summary[kTcpStates + static_cast<std::size_t>(offset)];
    }
  }

  // Socket memory sysctls. tcp_mem and udp_mem are host-wide; the others
  // belong to the sampler's network namespace, which is the target's here.
  void ReadSocketLimits(ResourceSample& p_sample)
  {
    auto& summary = p_sample.summary_;
    for (const auto& [path, first] :
         {std::pair{"/proc/sys/net/ipv4/tcp_mem", Field("tcp_mem_low")},
          std::pair{"/proc/sys/net/ipv4/udp_mem", Field("udp_mem_low")}})
    {
      if (const auto values = Read(path).and_then(ParseTriple))
      {
        std::ranges::copy(*values, summary.begin() + static_cast<long>(first));
      }
    }
    for (const auto& [path, field] :
         {std::pair{"/proc/sys/net/core/rmem_max", Field("rmem_max")},
          std::pair{"/proc/sys/net/core/wmem_max", Field("wmem_max")},
          std::pair{"/proc/sys/net/core/somaxconn", Field("somaxconn")}})
    {
      if (const auto text = Read(path))
      {
        summary[field] = ParseNumber<std::uint64_t>(Trim(*text))
                             .value_or(resource_wire::kUnavailable);
      }
    }
    static const auto kPageSize = ::sysconf(_SC_PAGESIZE);
    if (kPageSize > 0)
    {
      summary[Field("page_size")] = static_cast<std::uint64_t>(kPageSize);
    }
  }

  // Counters of the target's network namespace, through /proc/PID/net, so
  // they are right even when the target is in a container.
  void ReadNamespaceCounters(int p_pid, ResourceSample& p_sample)
  {
    auto& summary = p_sample.summary_;
    if (const auto text = Read(FixedString{"/proc/{}/net/snmp", p_pid}.CStr()))
    {
      ParseTableCounters(*text, resource_counters::kSnmp, summary);
    }
    // IPv6 UDP counters are separate; add them to IPv4's. A host without
    // IPv6 has no file, and IPv4 alone is the whole count.
    if (const auto text = Read(FixedString{"/proc/{}/net/snmp6", p_pid}.CStr()))
    {
      ParseSnmp6(*text, resource_counters::kSnmp, summary);
    }
    if (const auto text =
            Read(FixedString{"/proc/{}/net/netstat", p_pid}.CStr()))
    {
      ParseTableCounters(*text, resource_counters::kNetstat, summary);
    }
    if (const auto text = Read(FixedString{"/proc/{}/net/dev", p_pid}.CStr())
                              .and_then(ParseNetDev))
    {
      summary[Field("net_if_rx_errors")] = text->rx_errors_;
      summary[Field("net_if_rx_dropped")] = text->rx_dropped_;
      summary[Field("net_if_tx_errors")] = text->tx_errors_;
      summary[Field("net_if_tx_dropped")] = text->tx_dropped_;
    }
    if (const auto text =
            Read(FixedString{"/proc/{}/net/sockstat", p_pid}.CStr()))
    {
      ParseSockstat(*text, summary);
    }
  }

  // Uninitialized on purpose: ReadAtStart only exposes bytes written by pread.
  std::array<char, 32768> buffer_;
  FixedString cgroup_{""};
  std::vector<std::byte> diag_buffer_;
  std::optional<SocketDiag> diag_;
  RateLimitedLogger logger_;
  // Sorted by inode. Capacity is reserved at startup and never exceeded.
  std::vector<SocketFd> socket_fds_;
  // Namespace inet summaries and Unix peer inodes for local peer lookup.
  // Capacities are reserved once at startup.
  std::vector<InetPeerSummary> peer_index_;
  std::vector<std::pair<std::uint64_t, std::uint64_t>> unix_peers_;
  PeerScanBounds peer_bounds_{};
  std::array<PeerInodeEntry, kPeerCacheCapacity> peer_inode_cache_{};
  std::array<PendingPeerInode, kMaxPendingPeerInodes> pending_peers_{};
  std::size_t pending_peer_count_ = 0;
  std::size_t pending_peer_evict_ = 0;
  std::optional<Directory> peer_proc_dir_;
  std::optional<Directory> peer_fd_dir_;
  int peer_fd_pid_ = 0;
  std::optional<std::array<char, 16>> peer_fd_comm_;
  std::size_t peer_fd_links_ = 0;
  Nanoseconds peer_pass_end_{0};
  Nanoseconds peer_next_pass_at_{0};
  bool has_peer_pass_ = false;
  std::uint64_t peer_scan_steps_ = 0;
  std::uint64_t peer_scan_passes_ = 0;
  FullestSockets fullest_;
  Nanoseconds started_{0};  // the sample's clock_ reading at its start
  std::array<std::optional<Nanoseconds>, 2> tcp_ages_{};  // this sample's
  std::array<SocketFamilyCache, 5> socket_cache_{};
  std::uint64_t diag_dumps_ = 0;
  std::uint64_t cache_hits_ = 0;
  std::uint64_t cache_overflows_ = 0;
  bool links_hidden_ = false;
};

}  // namespace triangulator
