import Link from 'next/link';
import { cn } from '@/lib/utils';

interface BrandWordmarkProps {
  href?: string;
  className?: string;
}

export function BrandWordmark({ href = '/', className }: BrandWordmarkProps) {
  return (
    <Link
      href={href}
      className={cn(
        'inline-flex shrink-0 items-center gap-2.5 whitespace-nowrap rounded-md text-foreground transition-opacity hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
        className
      )}
    >
      <span
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-foreground text-background"
        aria-hidden="true"
      >
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          xmlns="http://www.w3.org/2000/svg"
        >
          <path
            d="M12 3L20 19H16.2L14.5 15.4H9.5L7.8 19H4L12 3ZM10.8 12.6H13.2L12 9.9L10.8 12.6Z"
            fill="currentColor"
          />
        </svg>
      </span>
      <span className="font-display text-[15px] font-semibold tracking-tight">
        AI Career Advisor
      </span>
    </Link>
  );
}
