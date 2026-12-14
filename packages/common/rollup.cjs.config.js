import resolve from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';

import pkg from './package.json' with { type: 'json' };

const external = [
    ...Object.keys(pkg.dependencies || {}),
    ...Object.keys(pkg.peerDependencies || {})
];

const config = {
    input: {
        env: 'dist/esm/env.js',
        'index': 'dist/esm/index.js',
        'rate-limit': 'dist/esm/rate-limit.js',
        utils: 'dist/esm/utils.js',
        errors: 'dist/esm/errors.js',
        logger: 'dist/esm/logger.js'
    },
    output: {
        dir: 'dist/cjs',
        format: 'cjs',
        exports: 'named',
        entryFileNames: '[name].cjs',
        chunkFileNames: '[name]-[hash].cjs'
    },
    external,
    plugins: [
        resolve(),
        commonjs()
    ]
};

export default config;
