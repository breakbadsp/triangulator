import type { SVGProps } from "react";

export interface SiliconDieLogoProps extends SVGProps<SVGSVGElement> {
  /** Pixel size for both width and height (default: 20). */
  size?: number;
}

/**
 * Unified Silicon Die Floorplan brand mark.
 * Pair with `.silicon-die` rules in `style.css` for the 900ms / 50ms Clock-Cycle Repack hover animation.
 */
export function SiliconDieLogo({
  size = 20,
  className = "",
  ...props
}: SiliconDieLogoProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      className={className ? `silicon-die ${className}` : "silicon-die"}
      {...props}
    >
      <rect x="2" y="2" width="28" height="28" rx="5.5" fill="#081712" />
      <rect
        className="die-blk die-core"
        x="5"
        y="5"
        width="12.5"
        height="12.5"
        rx="1.8"
        fill="#34C78B"
      />
      <rect
        className="die-blk die-io1"
        x="5"
        y="19.5"
        width="5.5"
        height="7.5"
        rx="1.5"
        fill="#185C42"
      />
      <rect
        className="die-blk die-io2"
        x="12.5"
        y="19.5"
        width="5"
        height="7.5"
        rx="1.5"
        fill="#34C78B"
      />
      <rect
        className="die-blk die-sram"
        x="19.5"
        y="14"
        width="7.5"
        height="13"
        rx="1.8"
        fill="#7BF0BE"
      />
      <rect
        className="die-blk die-ctrl"
        x="19.5"
        y="5"
        width="7.5"
        height="7"
        rx="1.5"
        fill="#FFFFFF"
      />
    </svg>
  );
}
