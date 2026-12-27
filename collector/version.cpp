#include "version.hpp"

#ifndef TRIANGULATOR_VERSION
#define TRIANGULATOR_VERSION "unknown"
#endif

namespace triangulator::collector
{

std::string_view BuildVersion() noexcept
{
  return TRIANGULATOR_VERSION;
}

}  // namespace triangulator::collector
