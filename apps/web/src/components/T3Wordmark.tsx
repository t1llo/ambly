import { AMBLY_APP_NAME } from "@t3tools/shared/amblyBrand";
import type { SVGProps } from "react";

export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 170 43" overflow="visible" xmlns="http://www.w3.org/2000/svg">
      <text
        x="0"
        y="43"
        fill="currentColor"
        fontFamily="inherit"
        fontSize="60"
        fontWeight="700"
        textLength="170"
        lengthAdjust="spacingAndGlyphs"
      >
        {AMBLY_APP_NAME}
      </text>
    </svg>
  );
}
