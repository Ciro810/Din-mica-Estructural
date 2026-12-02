plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// La interfaz y los visores viven en ../web; se compilan con npm y se empaquetan como assets.
val webDir = rootProject.file("../web")
val webAssets = layout.buildDirectory.dir("generated/webAssets")
val npm = if (System.getProperty("os.name").lowercase().contains("win")) "npm.cmd" else "npm"

val npmInstall by tasks.registering(Exec::class) {
    description = "Instala las dependencias de la capa web"
    workingDir = webDir
    commandLine(npm, "ci", "--no-audit", "--no-fund")
    inputs.files(webDir.resolve("package.json"), webDir.resolve("package-lock.json"))
    outputs.file(webDir.resolve("node_modules/.package-lock.json"))
}

val buildWeb by tasks.registering(Exec::class) {
    description = "Empaqueta la capa web en ../web/dist"
    dependsOn(npmInstall)
    workingDir = webDir
    commandLine(npm, "run", "build")
    inputs.dir(webDir.resolve("src"))
    inputs.dir(webDir.resolve("assets"))
    inputs.files(webDir.resolve("index.html"), webDir.resolve("build.mjs"), webDir.resolve("package.json"), webDir.resolve("package-lock.json"))
    outputs.dir(webDir.resolve("dist"))
}

val syncWebAssets by tasks.registering(Sync::class) {
    description = "Copia la capa web a los assets del APK"
    dependsOn(buildWeb)
    from(webDir.resolve("dist"))
    into(webAssets.map { it.dir("www") })
}

// Firma: por defecto la clave de instalación directa del repositorio (keystore/README.md).
// Para publicar con una clave propia se definen VISOR_KEYSTORE, VISOR_KEYSTORE_PASSWORD,
// VISOR_KEY_ALIAS y VISOR_KEY_PASSWORD en el entorno.
val ownKeystore: String? = System.getenv("VISOR_KEYSTORE")

android {
    namespace = "com.dinamicaestructural.visor"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.dinamicaestructural.visor"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "1.0.0"
    }

    signingConfigs {
        create("sideload") {
            storeFile = rootProject.file("keystore/visor-sideload.keystore")
            storePassword = "android"
            keyAlias = "visor"
            keyPassword = "android"
        }
        if (ownKeystore != null) {
            create("own") {
                storeFile = file(ownKeystore)
                storePassword = System.getenv("VISOR_KEYSTORE_PASSWORD")
                keyAlias = System.getenv("VISOR_KEY_ALIAS")
                keyPassword = System.getenv("VISOR_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        debug {
            signingConfig = signingConfigs.getByName("sideload")
        }
        release {
            // El código nativo es mínimo y el JavaScript ya va minificado
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName(if (ownKeystore != null) "own" else "sideload")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    sourceSets["main"].assets.srcDir(webAssets)

    lint {
        checkReleaseBuilds = false
    }

    packaging {
        resources.excludes += setOf("META-INF/*.kotlin_module", "META-INF/*.version")
    }
}

kotlin {
    // Se compila con el JDK que ejecuta Gradle (17 o posterior), generando bytecode de Java 17
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

tasks.named("preBuild") {
    dependsOn(syncWebAssets)
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.activity:activity:1.10.1")
}
