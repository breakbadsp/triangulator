// Curated explanations for common Linux kernel wait-channel (wchan) symbols.
// Unknown symbols return null so the UI shows only the raw symbol without guessing.
const WCHAN_HINTS: Readonly<Record<string, string>> = {
  // Futex / user-space locks & condition variables
  __futex_wait: "Waiting on a futex (mutex, condvar, or lock)",
  futex_wait_queue: "Waiting on a futex (mutex, condvar, or lock)",
  futex_wait_queue_me: "Waiting on a futex (mutex, condvar, or lock)",
  futex_wait: "Waiting on a futex (mutex, condvar, or lock)",
  do_futex: "Waiting on a futex (mutex, condvar, or lock)",
  // Multiplexed I/O
  ep_poll: "Waiting for events in epoll_wait()",
  do_epoll_wait: "Waiting for events in epoll_wait()",
  poll_schedule_timeout: "Waiting for file descriptors in poll()/select()",
  do_sys_poll: "Waiting for file descriptors in poll()",
  do_select: "Waiting for file descriptors in select()",
  core_sys_select: "Waiting for file descriptors in select()",
  io_cqring_wait: "Waiting for completions in io_uring",
  // Timers & sleeps
  hrtimer_nanosleep: "Sleeping in nanosleep() / clock_nanosleep()",
  do_nanosleep: "Sleeping in nanosleep()",
  schedule_hrtimeout_range: "Waiting on a high-resolution timeout",
  schedule_hrtimeout_range_clock: "Waiting on a high-resolution timeout",
  // Pipes, eventfds, fifos
  pipe_read: "Waiting for data to read from a pipe",
  pipe_write: "Blocked writing to a full pipe",
  pipe_wait: "Waiting on a pipe buffer",
  pipe_wait_readable: "Waiting for data to read from a pipe",
  anon_pipe_read: "Waiting for data to read from a pipe",
  anon_pipe_write: "Blocked writing to a full pipe",
  eventfd_read: "Waiting for an eventfd counter",
  inotify_read: "Waiting for filesystem events (inotify)",
  // Network & Unix sockets
  sk_wait_data: "Waiting for incoming data on a socket",
  __skb_wait_for_more_packets: "Waiting for incoming packets on a socket",
  tcp_recvmsg_locked: "Waiting to receive data on a TCP socket",
  sk_stream_wait_memory: "Blocked waiting for TCP send buffer space",
  inet_csk_accept: "Waiting for incoming connections in accept()",
  unix_stream_read_generic: "Waiting for data on a Unix stream socket",
  unix_dgram_recvmsg: "Waiting for a datagram on a Unix socket",
  unix_wait_for_peer: "Blocked waiting for a Unix socket peer to read",
  // Disk, block I/O & page cache
  io_schedule: "Waiting for block storage I/O to complete",
  blk_mq_get_tag: "Waiting for a block device request queue tag",
  rq_qos_throttle: "Throttled by block I/O QoS / writeback",
  rq_qos_wait: "Throttled by block I/O QoS / writeback",
  balance_dirty_pages: "Throttled by dirty page cache writeback",
  balance_dirty_pages_ratelimited: "Throttled by dirty page cache writeback",
  folio_wait_bit: "Waiting for a page cache folio (disk I/O or lock)",
  folio_wait_bit_common: "Waiting for a page cache folio (disk I/O or lock)",
  wait_on_page_bit: "Waiting for a page cache page (disk I/O or lock)",
  jbd2_log_wait_commit: "Waiting for ext4 journal commit (fsync)",
  // Kernel locks
  rwsem_down_read_slowpath:
    "Contending on a kernel read-write semaphore (read)",
  rwsem_down_write_slowpath:
    "Contending on a kernel read-write semaphore (write)",
  __mutex_lock: "Waiting on a kernel mutex",
  mutex_lock: "Waiting on a kernel mutex",
  // Process lifecycle & signals
  do_wait: "Waiting for a child process in wait()/waitpid()",
  sigsuspend: "Waiting for a signal in sigsuspend()",
  rt_sigsuspend: "Waiting for a signal in sigsuspend()",
  sigtimedwait: "Waiting for a signal in sigtimedwait()",
  do_sigtimedwait: "Waiting for a signal in sigtimedwait()",
  pause: "Paused waiting for a signal",
  wait_woken: "Waiting on a kernel wait queue",
};

/** Returns a concise plain-English explanation for a known wchan symbol, or null. */
export function wchanHint(wchan: string | undefined): string | null {
  if (!wchan) return null;
  return Object.hasOwn(WCHAN_HINTS, wchan)
    ? (WCHAN_HINTS[wchan] ?? null)
    : null;
}
