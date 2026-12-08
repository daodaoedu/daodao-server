import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        project: './tsconfig.json',
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['error', {
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrors: 'none',
      }],
      '@typescript-eslint/explicit-function-return-type': 'warn',
      '@typescript-eslint/no-non-null-assertion': 'warn',
      '@typescript-eslint/triple-slash-reference': 'error',
      '@typescript-eslint/no-inferrable-types': 'error',
      '@typescript-eslint/no-empty-object-type': 'off',
    },
  },
  {
    // Raw SQL 一律用 $queryRaw / $executeRaw tagged template 或 Prisma.sql，
    // 值走 bind 參數；禁止把字串拼進 *Unsafe（daodaoedu/daodao-server#276、#277）
    files: ['src/**/*.ts'],
    ignores: ['src/**/__tests__/**'],
    rules: {
      'no-restricted-properties': ['error',
        { property: '$queryRawUnsafe', message: '改用 $queryRaw tagged template 或 Prisma.sql，值以 bind 參數傳入（#276）' },
        { property: '$executeRawUnsafe', message: '改用 $executeRaw tagged template 或 Prisma.sql，值以 bind 參數傳入（#277）' },
      ],
    },
  },
  {
    ignores: ['node_modules/', 'dist/', '**/*.js', 'generated/'],
  }
);
