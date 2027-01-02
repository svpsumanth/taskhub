import org.gradle.api.file.DirectoryProperty
import org.gradle.api.file.FileSystemOperations
import org.gradle.api.tasks.InputFiles
import org.gradle.api.tasks.Internal
import org.gradle.api.tasks.OutputDirectory
import org.gradle.api.tasks.TaskAction
import javax.inject.Inject

plugins {
    id("com.android.application")
}

android {
    namespace = "io.github.svpsumanth.taskhub"
    compileSdk = 36

    defaultConfig {
        applicationId = "io.github.svpsumanth.taskhub"
        minSdk = 26
        targetSdk = 36
        versionCode = 3
        versionName = "0.3.0"
    }
    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

// The app shows the same web app as the site. Copy it from the repo root into
// the APK so it opens without a network connection.
abstract class SyncWeb : DefaultTask() {
    @get:Internal abstract val repo: DirectoryProperty
    @get:OutputDirectory abstract val out: DirectoryProperty
    @get:Inject abstract val fs: FileSystemOperations

    private val names = listOf("index.html", "*.js", "style.css", "manifest.webmanifest", "icons/**", "fonts/**")

    @get:InputFiles val web get() = repo.asFileTree.matching { include(names); exclude("sw.js") }

    @TaskAction fun run() {
        fs.sync {
            from(repo) { include(names); exclude("sw.js") }
            into(out.dir("web"))
        }
    }
}

val syncWeb = tasks.register<SyncWeb>("syncWeb") {
    repo.set(rootProject.layout.projectDirectory.dir(".."))
}

androidComponents {
    onVariants { variant ->
        variant.sources.assets?.addGeneratedSourceDirectory(syncWeb, SyncWeb::out)
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.17.0")
    implementation("androidx.activity:activity-ktx:1.13.1")
    implementation("androidx.webkit:webkit:1.18.0")
    implementation("androidx.work:work-runtime-ktx:2.12.0")
    implementation("com.google.android.gms:play-services-auth:22.0.0")
}
