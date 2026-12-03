import * as React from "react";

import { cn } from "@/lib/utils";

/** Callers associate the label with its control by passing `htmlFor` or wrapping the control. */
function Label({ className, htmlFor, ...props }: React.ComponentProps<"label">) {
  return (
    <label
      data-slot="label"
      htmlFor={htmlFor}
      className={cn(
        "flex items-center gap-2 text-ui-sm leading-none select-none group-data-[disabled=true]:pointer-events-none group-data-[disabled=true]:opacity-50 peer-disabled:cursor-default peer-disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

export { Label };
