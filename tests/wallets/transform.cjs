// These apps bundle ES modules but their package manifests default to CommonJS.
const ts = require('typescript');
module.exports = {
    process(source, fileName) {
        const compilerOptions = { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 };
        return { code: ts.transpileModule(source, { fileName, compilerOptions }).outputText };
    },
};
