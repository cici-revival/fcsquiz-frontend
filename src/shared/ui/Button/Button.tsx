import styles from './Button.module.css'
import { cn } from '@shared/lib/utils'
import { Slot } from '@radix-ui/react-slot'


export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  asChild?: boolean
  variant?: 'default' | 'destructive' | 'outline' | 'secondary' | 'ghost' | 'link'
  size?: 'default' | 'sm' | 'lg' | 'icon'
}

export function Button({
  asChild = false,
  className,
  variant = 'default',
  size = 'default',
  ...props
}: ButtonProps) {
  const Component = asChild ? Slot : 'button'

  return (
    <Component
      className={cn(
        styles.button,
        styles[variant],
        styles[`size-${size}`],
        className
      )}
      {...props}
    />
  )
}
