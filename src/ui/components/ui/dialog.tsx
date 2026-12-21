import * as React from 'react';
import { SheetContent } from '@/components/ui/sheet';

// Settings and details share the same Radix focus scope, backdrop and close path.
export {
  Sheet as Dialog,
  SheetClose as DialogClose,
  SheetDescription as DialogDescription,
  SheetFooter as DialogFooter,
  SheetHeader as DialogHeader,
  SheetOverlay as DialogOverlay,
  SheetPortal as DialogPortal,
  SheetTitle as DialogTitle,
  SheetTrigger as DialogTrigger,
} from '@/components/ui/sheet';

export const DialogContent = React.forwardRef<
  React.ComponentRef<typeof SheetContent>,
  React.ComponentPropsWithoutRef<typeof SheetContent>
>((props, ref) => <SheetContent variant="settings" {...props} ref={ref} />);
DialogContent.displayName = 'DialogContent';
