import type { ComponentProps } from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'
import { twMerge } from 'tailwind-merge'
import { clsx } from 'clsx'

const buttonVariants = cva(
  'btn inline-flex shrink-0 items-center justify-center gap-2 font-bold transition-colors disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-2',
  {
    variants: {
      variant: {
        primary: 'primary',
        secondary: 'secondary',
        quiet: 'quiet',
        danger: 'danger',
        success: 'success',
      },
      size: { md: 'regular', sm: 'compact', icon: 'square' },
    },
    defaultVariants: { variant: 'primary', size: 'md' },
  },
)
export function Button({
  className,
  variant,
  size,
  asChild = false,
  type = 'button',
  ...props
}: ComponentProps<'button'> & VariantProps<typeof buttonVariants> & { asChild?: boolean }) {
  const Comp = asChild ? Slot : 'button'
  return (
    <Comp
      data-slot="button"
      type={type}
      className={twMerge(clsx(buttonVariants({ variant, size }), className))}
      {...props}
    />
  )
}
