import { useEffect, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";

type Ask = {
  title: string;
  description?: string;
  confirmLabel?: string;
  destructive?: boolean;
  resolve: (ok: boolean) => void;
};

let show: ((ask: Ask) => void) | null = null;
const waiting: (() => void)[] = [];

/** Resolves once the dialog can be shown (a link can open the app before it has rendered). */
export function confirmReady(timeoutMs = 5000): Promise<void> {
  if (show) return Promise.resolve();
  return new Promise((resolve) => {
    waiting.push(resolve);
    setTimeout(resolve, timeoutMs);
  });
}

/** A styled replacement for window.confirm(). Resolves true when the user confirms. */
export function confirmAction(opts: Omit<Ask, "resolve">): Promise<boolean> {
  return new Promise((resolve) => {
    if (!show) return resolve(window.confirm(opts.title));
    show({ ...opts, resolve });
  });
}

/** Mount once near the root. */
export function ConfirmHost() {
  const [ask, setAsk] = useState<Ask | null>(null);
  useEffect(() => {
    show = setAsk;
    for (const resolve of waiting.splice(0)) resolve();
    return () => {
      show = null;
    };
  }, []);

  const finish = (ok: boolean) => {
    ask?.resolve(ok);
    setAsk(null);
  };

  return (
    <AlertDialog open={!!ask} onOpenChange={(open) => !open && finish(false)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{ask?.title}</AlertDialogTitle>
          {ask?.description && <AlertDialogDescription>{ask.description}</AlertDialogDescription>}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => finish(false)}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant={ask?.destructive ? "destructive" : "default"}
            className={
              ask?.destructive
                ? "bg-destructive text-white hover:bg-destructive/90 dark:bg-destructive dark:text-white dark:hover:bg-destructive/90"
                : undefined
            }
            onClick={() => finish(true)}
          >
            {ask?.confirmLabel ?? "Continue"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
